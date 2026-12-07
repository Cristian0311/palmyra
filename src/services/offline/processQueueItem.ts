import { getSupabase } from '../../lib/supabase';
import { hasUserPermission } from '../../utils/permissions';
import { useStore } from '../../store/useStore';
import type { OfflineQueueItem } from '../offlineQueue';
import type { Transaction, CashRegisterSession, Customer, ReturnItem, InventoryLevel } from '../../types';
import {
  getOfflineQueue,
  removeFromOfflineQueue,
  isOfflineQueueItemRemoved,
  clearOfflineQueueRemovalMark,
  setOfflineQueueMemory,
  persistOfflineQueueSnapshot
} from '../offlineQueue';
import {
  callOpenSessionRPCWithId, callProcessTransactionRPC, callVoidTransactionRPC, callGetCompensationSettingsRPC,
  callCompleteReturnRPC, callTransferInventoryRPC, callTransferInventoryBulkRPC, callReceiveSupplierOrderRPC,
  callReceiveTransferRPC, callCancelTransferRPC,
  callStartInventoryAuditRPC, callSaveInventoryAuditCountRPC, callRequestInventoryAuditRecountRPC, callApproveInventoryAuditRPC,
  callCancelSessionRPC,
  callBankInternalTransferRPC, callDeleteBankInternalTransferRPC, callDeleteBankTransactionRPC, callDeleteBankCardRPC, callProcessBankTransactionRPC,
  setBankCardBalanceToSupabase, pullBranchInventoryFromSupabase,
  pushCashSessionToSupabase, deleteProductFromSupabase, pullTransferHistoryFromSupabase,
  pushBranchToSupabase, deleteBranchFromSupabase, pushCategoryToSupabase, deleteCategoryFromSupabase, deleteSupplierFromSupabase, deleteUserFromSupabase,
  pushProductToSupabase, pushUserToSupabase, pushWarrantyToSupabase, pushTimeShiftToSupabase, deleteBankCardFromSupabase,
  pushQuoteToSupabase, pushBankCardToSupabase, updateBankCardMetadataToSupabase, pushReturnToSupabase, pushReturnRefundToSupabase, stableOfflineEntityUuid, stableLegacySaleUuid, deleteQuoteFromSupabase,
  pushSupplierToSupabase, pushSupplierOrderToSupabase, pushInventoryAuditToSupabase,
  pushSalarySettlementToSupabase, hasPayrollEmployeeForSettlement, pushInventoryToSupabase, pushCurrencyToSupabase,
  pushCashMovementToSupabase, deleteCashMovementFromSupabase, pushCashSessionMetadataToSupabase,
  applyInventoryAdjustmentToSupabase, reconcileInventoryToSupabase
} from '../supabaseSync';
import { collapseSaleItemEchoes, fetchChildRows } from '../supabaseSync/pull/childRows';
import { addSyncLog } from '../../utils/syncLogger';
import { getActiveTenant } from '../tenant';
import { filterLocalTransfers } from '../localDb/repositories';
import {
  settleTransferRows,
  classifyTransferResolutionError,
  registerTransferStatusOverrides,
  applyTransferStatusOverrides
} from '../cloudSync/transferHistory';
import { reconcileBankCanonical } from './reconcileBank';
import { replaceWarehouseInventory, replaceWarehousesInventory } from './reconcileInventory';
import { reconcileSupplierReceiveCanonical } from './reconcileSupplierReceive';
import { rememberOfflinePosCredential } from "../offlinePosAuth";
import { describeSyncFailure, isPermanentSyncRejection } from './syncContract';
/**
 * SQLSTATE que, por sí mismos, hacen imposible que el replay prospere:
 * violaciones de clave/foránea/check, permisos revocados, tipos inválidos,
 * función inexistente o conflicto de idempotencia.
 *
 * `P0001` (raise_exception) NO está aquí a propósito: es el código genérico de
 * las reglas de negocio y de los mensajes de Postgres. Muchos de esos rechazos
 * se corrigen después (stock, alcance de almacén, límite del plan) y descartar
 * el ítem al primer intento perdía trabajo del usuario sin rastro. Solo un
 * subconjunto explícito de mensajes P0001 es irreversible (ver abajo).
 */
const PERMANENT_SYNC_SQL_CODES = new Set([
  '23503', '23505', '42501', '22003', '22P02', '23514', '42883', '22007',
  'IDEMPOTENCY_CONFLICT'
]);

/**
 * Mensajes P0001 irreversibles: la fila objetivo no existe o el usuario no
 * pertenece a la empresa, así que reintentar el mismo payload nunca funcionará.
 * `permission_denied` y `authentication_required` quedan fuera: un permiso o
 * una sesión se pueden recuperar y el reintento vuelve a intentarlo.
 */
const IRREVERSIBLE_BUSINESS_ERRORS =
  /sale_not_found|return_not_found|company_access_denied|transfer_not_found|unknown_table|invalid_operation_id/i;

/**
 * Tipos de movimiento bancario que la UI/RPC entienden. Un valor fuera de esta
 * lista se marca como conflicto visible: convertirlo en `withdrawal` (como hacía
 * la lectura de Supabase) invertía el signo del dinero sin ningún aviso.
 */
const KNOWN_BANK_TRANSACTION_TYPES = new Set(['deposit', 'withdrawal', 'payment_received', 'supplier_payment']);

function isPermanentSyncFailure(code: unknown, message?: unknown): boolean {
  const token = String(code || '');
  if (PERMANENT_SYNC_SQL_CODES.has(token)) return true;
  if (token === 'P0001') return IRREVERSIBLE_BUSINESS_ERRORS.test(String(message || ''));
  return false;
}

/**
 * `can(...)` local: el estado de sesión ya expone rol y permisos, así que una
 * clasificación de error puede consultarlos sin crear un contrato nuevo.
 */
function can(permission: string): boolean {
  try {
    const user = useStore.getState()?.currentUser as
      | { role?: string; permissions?: string[] }
      | null
      | undefined;
    if (!user) return false;
    return hasUserPermission(user, permission);
  } catch {
    return false;
  }
}

class PermanentSyncError extends Error {
  permanent = true;
}

/**
 * Rechazo definitivo del servidor con causa ya traducida. Se lanza cuando el RPC
 * devuelve un código permanente conocido (`invalid_warehouse`, `invalid_product`,
 * `location_access_denied`, ...): reintentar el mismo payload no puede prosperar
 * porque la fila objetivo (el almacén) se dio de baja o el acceso fue revocado.
 *
 * El motor de sincronización convierte este error en `status: 'conflict'`: sale
 * de "restantes", queda como fallo definitivo visible y bloquea solo las
 * operaciones que dependan de ella. La operación NO se borra de la cola, así que
 * no perdemos trabajo sin rastro; el operador decide si repite o descarta.
 *
 * `refreshCloudState` se usa cuando el rechazo pudo dejar una parte aplicada (el
 * lote quedó a medias): se recarga el inventario de la nube antes de notificar.
 * No se inventa ninguna reparación de datos local.
 */
async function terminalInventoryRejection(
  res: { error?: string; errorCode?: string; conflict?: boolean },
  item: OfflineQueueItem,
  fallbackMessage: string,
  options: { refreshCloudState?: boolean } = {}
): Promise<never> {
  const code = String(res.errorCode || '').trim();
  const message = describeSyncFailure(code || res.error || fallbackMessage, item.type);
  try {
    if (options.refreshCloudState) await useStore.getState().refreshBranchInventory?.();
    useStore.getState().addNotification('Operación de inventario rechazada', 'error', message);
  } catch {
    // Notificar nunca puede tapar el rechazo: el error se lanza igual.
  }
  throw new PermanentSyncError(message);
}

/**
 * `applyInventoryAdjustmentToSupabase`/`reconcileInventoryToSupabase` declaran su
 * rama de éxito sin `errorCode`, pero en runtime el envoltorio puede traerlo. Se
 * lee por cast explícito para no depender de esa firma ni tocar supabaseSync/*.
 */
type InventoryRejection = { success?: boolean; conflict?: boolean; error?: string; errorCode?: string };
function asInventoryRejection(value: unknown): InventoryRejection | null {
  return value && typeof value === 'object' ? value as InventoryRejection : null;
}

/**
 * Normaliza los errores del alta/edición de trabajadores. El RPC
 * `create_employee_pos_secure` lanza `warehouse_out_of_scope` (P0001) cuando
 * los almacenes elegidos quedan fuera del alcance del usuario. No es un
 * descarte si quien opera tiene `employees.manage`: puede pedir/ajustar su
 * alcance y reintentar, así que el ítem se conserva en la cola con el motivo
 * claro. Sin ese permiso nunca podrá resolverlo y se marca como conflicto.
 */
function normalizeEmployeeSyncError(error: unknown): unknown {
  const message = String((error as { message?: unknown } | null)?.message ?? error ?? '');
  if (!/warehouse_out_of_scope/i.test(message)) return error;
  const detail = `Los almacenes del trabajador quedaron fuera de tu alcance (${message}).`;
  if (can('employees.manage')) {
    const retriable = new Error(
      `${detail} Asigna esos almacenes en tu alcance y reintenta; la operación se conserva en la cola.`
    );
    const code = (error as { code?: unknown } | null)?.code;
    if (code) (retriable as Error & { code?: unknown }).code = code;
    return retriable;
  }
  return new PermanentSyncError(
    `${detail} Solo un usuario con permiso de gestionar empleados puede completar esta operación.`
  );
}

/** Tras este número de intentos el error persistido deja de ser un simple reintento. */
const OFFLINE_RETRY_VISIBILITY_THRESHOLD = 5;

/**
 * Anota el error que abandona el replay para que `lastError` (persistido por el
 * motor de sincronización) explique, a partir del tope de reintentos, que la
 * operación sigue guardada y requiere revisión. Nunca cambia la clasificación
 * ni elimina el ítem: un fallo de red/5xx sigue siendo reintentable.
 *
 * El mensaje base se traduce SIEMPRE con `describeSyncFailure`, de modo que el
 * código crudo del servidor (`invalid_warehouse`) nunca llegue al operador ni
 * siquiera en el rastro de reintentos. Para un rechazo ya marcado como
 * permanente, el mensaje generado por el replay está traducido: solo se añade
 * cuántos intentos lleva y que requiere revisión manual.
 */
function withRetryTrace(error: unknown, item: OfflineQueueItem): unknown {
  const attempts = Number(item?.retryCount || 0) + 1;
  if (attempts < OFFLINE_RETRY_VISIBILITY_THRESHOLD) return error;
  const source = error as
    | { message?: unknown; permanent?: boolean; code?: unknown; status?: unknown; statusCode?: unknown; details?: unknown; hint?: unknown }
    | null;
  const rawMessage = String(source?.message ?? error ?? 'Error desconocido');
  if (rawMessage.includes('la operación se conserva en la cola')) return error;
  const isPermanent = source?.permanent === true;
  const baseMessage = isPermanent
    ? rawMessage
    : describeSyncFailure(source?.code ?? rawMessage, item?.type);
  const tail = isPermanent
    ? `Intento ${attempts}: el servidor rechazó esta operación de forma definitiva y no se volverá a reintentar. Repítela o elimínala desde la lista de la cola (pulsa el indicador de pendientes).`
    : `${baseMessage} · Intento ${attempts}: la operación se conserva en la cola (estado de error visible) hasta que se corrija la causa o se descarte manualmente.`;
  const annotated = Object.assign(
    new Error(isPermanent ? `${baseMessage} · ${tail}` : tail),
    {
      permanent: source?.permanent === true,
      ...(source?.code !== undefined ? { code: source.code } : {}),
      ...(source?.status !== undefined ? { status: source.status } : {}),
      ...(source?.statusCode !== undefined ? { statusCode: source.statusCode } : {}),
      ...(source?.details !== undefined ? { details: source.details } : {}),
      ...(source?.hint !== undefined ? { hint: source.hint } : {})
    }
  );
  return annotated;
}

export async function processQueueItem(supabase: any, item: OfflineQueueItem): Promise<boolean> {
  try {
    return await replayQueueItem(supabase, item);
  } catch (error) {
    throw withRetryTrace(error, item);
  }
}

async function replayQueueItem(supabase: any, item: OfflineQueueItem): Promise<boolean> {
  const { type, data } = item;
  switch (type) {
    case 'employee_create': {
      const d = data || {};
      if (!d.companyId || !d.localEmployeeId || !d.fullName || !d.employeeCode || !d.roleId || !Array.isArray(d.warehouseIds) || !d.warehouseIds.length) {
        throw new PermanentSyncError('Trabajador offline incompleto.');
      }
      // Keep the UUID created on the offline device as the canonical employee ID.
      // Later queued actions (status, edit, delete) can then safely target the same row.
      const { error: employeeError } = await supabase.rpc('create_employee_pos_secure', {
        p_company_id: d.companyId,
        p_employee_id: d.localEmployeeId,
        p_employee_code: d.employeeCode,
        p_full_name: d.fullName,
        p_base_salary: Number(d.baseSalary) || 0,
        p_role_id: d.roleId,
        p_warehouse_ids: d.warehouseIds,
        p_pos_password: d.sendInvite ? null : (String(d.posPassword || '').trim() || null)
      });
      if (employeeError) throw normalizeEmployeeSyncError(employeeError);

      if (!d.sendInvite && String(d.posPassword || "").trim()) {
        await rememberOfflinePosCredential(String(d.companyId), String(d.localEmployeeId), String(d.posPassword).trim());
      }

      if (d.sendInvite) {
        const { data: invitation, error } = await supabase.rpc('create_company_invitation', {
          p_company_id: d.companyId,
          p_employee_id: d.localEmployeeId,
          p_email: String(d.email || '').trim().toLowerCase(),
          p_role_id: d.roleId,
          p_warehouse_ids: d.warehouseIds
        });
        if (error) throw error;
        const invite = invitation as any;
        if (invite?.token && d.email) {
          const { error: mailError } = await supabase.functions.invoke('send-company-invitation', { body: {
            companyId: d.companyId,
            employeeId: d.localEmployeeId,
            email: invite.email || String(d.email).trim().toLowerCase(),
            name: d.fullName,
            token: invite.token
          }});
          if (mailError) console.warn('[offlineSync] Trabajador creado pero la invitación no pudo enviarse:', mailError);
        }
      }
      return true;
    }
    case 'team_role_upsert': {
      const d = data || {};
      if (!d.companyId || !d.roleId || !d.key || !d.name || !Array.isArray(d.permissionKeys)) {
        throw new PermanentSyncError('Rol offline incompleto.');
      }
      const { error } = await supabase.rpc('upsert_company_role', {
        p_company_id: d.companyId,
        p_role_id: d.roleId,
        p_key: d.key,
        p_name: d.name,
        p_description: d.description || '',
        p_permission_keys: d.permissionKeys
      });
      if (error) throw error;
      return true;
    }
    case 'team_compensation_settings': {
      const d = data || {};
      if (!d.companyId || !['fixed_product', 'sales_percent'].includes(String(d.mode))) {
        throw new PermanentSyncError('Configuración offline de compensación incompleta.');
      }
      const rate = Math.max(0, Math.min(100, Number(d.percentRate) || 0));
      const { error } = await supabase.rpc('upsert_compensation_settings', {
        p_company_id: d.companyId,
        p_mode: d.mode,
        p_percent_rate: d.mode === 'sales_percent' ? rate : 0,
        p_fixed_amount: 0,
        p_worker_count: 1,
        p_active: true
      });
      if (error) throw error;
      return true;
    }
    case 'employee_status': {
      const d = data || {};
      if (!d.employeeId || typeof d.active !== 'boolean') throw new PermanentSyncError('Cambio offline de estado de empleado incompleto.');
      const { error } = await supabase.rpc('set_company_employee_status', {
        p_employee_id: d.employeeId,
        p_active: d.active
      });
      if (error) throw error;
      return true;
    }
    case 'employee_delete': {
      const employeeId = String(data?.employeeId || '');
      if (!employeeId) throw new PermanentSyncError('Eliminación offline de empleado sin ID.');
      // A previous attempt may have committed just before the connection dropped.
      // Treat a missing row as an idempotent success rather than retrying forever.
      const { data: employee, error: lookupError } = await supabase
        .from('employees')
        .select('id')
        .eq('id', employeeId)
        .maybeSingle();
      if (lookupError) throw lookupError;
      if (!employee) return true;
      const { error } = await supabase.rpc('delete_company_employee', { p_employee_id: employeeId });
      if (error) throw error;
      return true;
    }
    case 'invitation_revoke': {
      const companyId = String(data?.companyId || '');
      const employeeId = String(data?.employeeId || '');
      if (!companyId || !employeeId) throw new PermanentSyncError('Revocación offline de invitación sin empresa o empleado.');
      const { data: pendingInvite, error: lookupError } = await supabase
        .from('company_invitations')
        .select('id')
        .eq('company_id', companyId)
        .eq('employee_id', employeeId)
        .eq('status', 'pending')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (lookupError) throw lookupError;
      if (!pendingInvite?.id) return true; // It may already have been revoked by a queued access-mode change.
      const { error } = await supabase.rpc('revoke_company_invitation', { p_invitation_id: pendingInvite.id });
      if (error) throw error;
      return true;
    }
    case 'device_access_revoke': {
      const employeeId = String(data?.employeeId || '');
      const linkIds = Array.isArray(data?.linkIds)
        ? data.linkIds.map((id: unknown) => String(id || '').trim()).filter(Boolean)
        : [];
      if (!employeeId || !linkIds.length) throw new PermanentSyncError('Revocación offline de enlaces de acceso sin trabajador o enlaces.');
      // Expirar es idempotente: la RPC solo toca filas pendientes de la empresa
      // del solicitante, así que un reintento no vuelve a expirar nada.
      const { error } = await supabase.rpc('revoke_device_access_links', { p_employee_id: employeeId, p_ids: linkIds });
      if (error) {
        // Sin la migración aplicada el servidor no conoce la función: reintentar
        // no lo cambia, así que se reporta como conflicto definitivo y visible.
        if (/does not exist|Could not find the function|42883|PGRST201/i.test(String(error.message || ''))) {
          throw new PermanentSyncError('El servidor todavía no acepta revocar enlaces de acceso. Actualiza PALMYRA y vuelve a intentarlo.');
        }
        throw error;
      }
      return true;
    }
    case 'employee_update': {
      const d = data || {};
      if (!d.companyId || !d.employeeId || !d.fullName || !d.employeeCode || !d.roleId || !Array.isArray(d.warehouseIds) || !d.warehouseIds.length) {
        throw new PermanentSyncError('Actualización offline del trabajador incompleta.');
      }
      if (d.sendInvite) {
        const { error: updateError } = await supabase.rpc('create_employee_pos_secure', {
          p_company_id: d.companyId,
          p_employee_id: d.employeeId,
          p_employee_code: d.employeeCode,
          p_full_name: d.fullName,
          p_base_salary: Number(d.baseSalary) || 0,
          p_role_id: d.roleId,
          p_warehouse_ids: d.warehouseIds,
          p_pos_password: null
        });
        if (updateError) throw normalizeEmployeeSyncError(updateError);

        if (!d.employeeUserId) {
          const { data: invite, error: inviteError } = await supabase.rpc('create_company_invitation', {
            p_company_id: d.companyId,
            p_employee_id: d.employeeId,
            p_email: String(d.email || '').trim().toLowerCase(),
            p_role_id: d.roleId,
            p_warehouse_ids: d.warehouseIds
          });
          if (inviteError) throw inviteError;
          if ((invite as any)?.token && d.email) {
            const { error: mailError } = await supabase.functions.invoke('send-company-invitation', { body: {
              companyId: d.companyId,
              employeeId: d.employeeId,
              email: (invite as any).email || String(d.email).trim().toLowerCase(),
              name: d.fullName,
              token: (invite as any).token
            }});
            if (mailError) console.warn('[offlineSync] Trabajador actualizado pero la invitación no pudo enviarse:', mailError);
          }
        }
      } else {
        const { error } = await supabase.rpc('create_employee_pos_secure', {
          p_company_id: d.companyId,
          p_employee_id: d.employeeId,
          p_employee_code: d.employeeCode,
          p_full_name: d.fullName,
          p_base_salary: Number(d.baseSalary) || 0,
          p_role_id: d.roleId,
          p_warehouse_ids: d.warehouseIds,
          p_pos_password: String(d.posPassword || '').trim() || null
        });
        if (error) throw normalizeEmployeeSyncError(error);
        if (String(d.posPassword || "").trim()) {
          await rememberOfflinePosCredential(String(d.companyId), String(d.employeeId), String(d.posPassword).trim());
        }
      }
      return true;
    }
    case 'cash_movement': {
      const movement = data as {
        id:string; sessionId:string; type:'income'|'expense'; amount:number; currencyCode:string; description?:string
      };
      const ok = await pushCashMovementToSupabase({
        id: movement.id,
        sessionId: movement.sessionId,
        type: movement.type,
        amount: Math.abs(Number(movement.amount)||0),
        currencyCode: movement.currencyCode,
        description: movement.description || '',
        throwOnError: true
      });
      return true;
    }
    case 'cash_movement_delete': {
      const movement = data as { id:string; sessionId:string };
      const ok = await deleteCashMovementFromSupabase({ id: movement.id, sessionId: movement.sessionId });
      if (!ok) throw new Error('No se pudo sincronizar la eliminación del movimiento de caja.');
      return true;
    }
    case 'cash_session': {
      const session = data as CashRegisterSession & { __operation?: 'open' | 'close' | 'cancel' | 'snapshot'; settlement?: any; closedAt?: string };

      // Compatibilidad con snapshots de versiones anteriores: si todavía existe
      // una operación cash_session que contiene movimientos, los reescribimos
      // mediante la API idempotente de movimientos para no perderlos al migrar
      // de snapshots completos a operaciones independientes.
      const syncLegacySessionMovements = async () => {
        for (const movement of session.movements || []) {
          const ok = await pushCashMovementToSupabase({
            id: movement.id,
            sessionId: session.id,
            type: movement.type,
            amount: Math.abs(Number(movement.amount) || 0),
            currencyCode: movement.currencyCode,
            description: movement.description || '',
            throwOnError: true
          });
        }
      };
      if (session.__operation === 'cancel' || String(item.actionId).startsWith('cash-cancel:')) {
        // La cancelación se aplicó por completo en el dispositivo cuando se
        // encoló; aquí solo se confirma en la nube. Nunca se reaplican parches
        // locales ni se restauran cantidades, así que el replay es idempotente.
        const tenant = await getActiveTenant();
        const { data: remoteSession, error: remoteReadError } = await supabase
          .from('cash_sessions')
          .select('id,status')
          .eq('id', session.id)
          .eq('company_id', tenant.companyId)
          .maybeSingle();
        if (remoteReadError) throw remoteReadError;
        // Turno inexistente o ya anulado en la nube: rechazo definitivo que se
        // trata como éxito para no reintentar eternamente algo ya resuelto.
        if (!remoteSession) return true;
        const remoteStatus = String(remoteSession.status || '');
        if (remoteStatus === 'voided' || remoteStatus === 'cancelled') return true;

        const cancelData = session as CashRegisterSession & { cancelUserId?: string; cancelReason?: string };
        const res = await callCancelSessionRPC(
          session.id,
          String(cancelData.cancelUserId || session.userId || ''),
          String(cancelData.cancelReason || '').trim() || 'Cancelación de turno'
        );
        if (res.success) return true;
        const rejection = String(res.error || '');
        // El servidor ya lo considera anulado/no encontrado: misma idempotencia.
        if (/ya no existe|ya está anulado/i.test(rejection)) return true;
        // Permisos insuficientes o RPC ausente no se arreglan reintentando.
        if (/No tienes permiso|no tiene la versión actual del RPC/i.test(rejection)) {
          throw new PermanentSyncError(rejection);
        }
        throw new Error(rejection || 'No se pudo cancelar el turno');
      }
      if (session.__operation === 'close') {
        const settlement = session.settlement;
        if (!settlement) throw new Error('Cierre offline sin liquidación asociada');

        // Recuperación de sesiones antiguas: una cola de cierre puede sobrevivir
        // a una versión en la que la operación de apertura ya fue retirada.
        // Si el turno no existe todavía en Supabase, recreamos exactamente ese
        // turno mediante el RPC idempotente de apertura antes de intentar cerrar.
        // Si ya está cerrado, no intentamos reabrirlo ni insertar movimientos
        // sobre una sesión cerrada.
        let remoteSessionStatus: string | null = null;
        const { data: existingRemoteSession, error: remoteSessionError } = await supabase
          .from('cash_sessions')
          .select('id,status')
          .eq('id', session.id)
          .eq('company_id', (await getActiveTenant()).companyId)
          .maybeSingle();
        if (remoteSessionError) throw remoteSessionError;
        if (!existingRemoteSession) {
          const openRecovery = await callOpenSessionRPCWithId(session);
          if (!openRecovery.success) {
            throw new Error(openRecovery.error || 'No se pudo recuperar el turno antes del cierre.');
          }
          remoteSessionStatus = 'open';
        } else {
          remoteSessionStatus = String(existingRemoteSession.status || '');
        }

        // Las ventas offline ya fueron procesadas (o marcadas como conflicto)
        // antes del cierre por el grafo de dependencias. Recalculamos las
        // comisiones desde las ventas que realmente existen en Supabase para
        // que una venta rechazada no termine dentro de la liquidación salarial.
        const { data: persistedSales, error: salesError } = await supabase
          .from('sales')
          .select('id,status,total,employee_id,seller_user_id,metadata')
          .eq('cash_session_id', session.id);
        if (salesError) throw salesError;

        const completedSaleIds = (persistedSales || [])
          .filter((sale: any) => sale.status === 'completed')
          .map((sale: any) => sale.id);

        let commissions = 0;
        if (completedSaleIds.length) {
          const tenant = await getActiveTenant();
          const [itemsRes, productsRes, employeesRes, compensationRes] = await Promise.all([
            fetchChildRows(supabase, 'sale_items', 'sale_id', completedSaleIds),
            supabase.from('products').select('id,commission_fixed,commission_percent').eq('company_id', tenant.companyId),
            supabase.from('employees').select('id,user_id,compensation_type,sales_percentage').eq('company_id', tenant.companyId).eq('active', true),
            callGetCompensationSettingsRPC()
          ]);
          if (productsRes.error) throw productsRes.error;
          if (employeesRes.error) throw employeesRes.error;
          if (!compensationRes.success) throw new Error(compensationRes.error || 'No se pudo obtener la configuración de compensación.');

          const productMap = new Map<string, any>((productsRes.data || []).map((p: any) => [p.id, p]));
          const employeeById = new Map<string, any>((employeesRes.data || []).map((e: any) => [e.id, e]));
          const employeeByUserId = new Map<string, any>((employeesRes.data || []).filter((e: any) => e.user_id).map((e: any) => [e.user_id, e]));
          const saleMap = new Map<string, any>((persistedSales || []).map((s: any) => [s.id, s]));

          // Las líneas espejo del bucle eco (PK derivada, contenido idéntico) no
          // son ventas: en modo `fixed_product` la comisión se paga por fila, así
          // que cada copia multiplicaba el salario (medido 2.48x en MARE). Se
          // desautorizan con el mismo criterio que la lectura de Reportes: solo
          // cuando el subtotal sin copias reproduce `sales.total`.
          const logicalItems = collapseSaleItemEchoes(itemsRes, saleId => saleMap.get(saleId)?.total);

          const processedPercentageSales = new Set<string>();
          for (const saleItem of logicalItems) {
            const product = productMap.get(saleItem.product_id);
            const sale = saleMap.get(saleItem.sale_id);
            if (!product || !sale) continue;

            const quantity = Number(saleItem.quantity) || 0;
            const metadataSellers = Array.isArray(sale.metadata?.sellerEmployeeIds)
              ? sale.metadata.sellerEmployeeIds.map((id: unknown) => String(id)).filter(Boolean)
              : [];
            const sellerIds: string[] = Array.from(new Set<string>(
              (metadataSellers.length
                ? metadataSellers
                : [
                    sale.employee_id ? String(sale.employee_id) : '',
                    sale.seller_user_id ? String(sale.seller_user_id) : '',
                    session.userId ? String(session.userId) : ''
                  ]).map((id: unknown) => String(id)).filter(Boolean)
            ));
            const splitFactor = Math.max(1, sellerIds.length);
            const globalMode = compensationRes.data?.mode === 'sales_percent' ? 'sales_percentage' : 'fixed_product';
            const globalRate = Math.max(0, Math.min(100, Number(compensationRes.data?.percent_rate) || 0));

            if (globalMode === 'sales_percentage') {
              if (!processedPercentageSales.has(sale.id)) {
                const sellerRates = sellerIds.map(sellerId =>
                  employeeById.get(sellerId) || employeeByUserId.get(sellerId)
                );
                const effectiveRate = sellerRates.length
                  ? sellerRates.reduce((sum, seller) =>
                      sum + Math.max(0, Math.min(100, Number(seller?.sales_percentage ?? globalRate) || 0)), 0
                    ) / sellerRates.length
                  : globalRate;
                commissions += Math.max(0, Number(sale.total) || 0) * effectiveRate / 100;
                processedPercentageSales.add(sale.id);
              }
            } else {
              // Each sale_items row is a separate quantity-bearing line. Do not
              // deduplicate by product ID: the same product can appear in
              // multiple lines (including different variants) in one sale.
              commissions += ((Number(product.commission_fixed) || 0) * quantity) / splitFactor;
            }
          }
        }

        const discrepancyDeduction = Number(settlement.discrepancyDeduction) || 0;
        const recalculatedSettlement = {
          ...settlement,
          commissions,
          total: Math.max(0, (Number(settlement.baseSalary) || 0) + commissions - discrepancyDeduction)
        };

        // Compatibilidad con snapshots antiguos: sus movimientos deben existir
        // antes de cerrar el turno, porque el RPC de movimientos exige una sesión abierta.
        if (remoteSessionStatus === 'open') {
          await syncLegacySessionMovements();
        }

        const res = await (await import('../supabaseSync')).callCloseSessionRPC(
          session.id,
          session.closingBalances || [],
          session.closedAt || new Date().toISOString(),
          session.notes || '',
          recalculatedSettlement,
          Number.isFinite(Number(session.expectedBalance)) ? Number(session.expectedBalance) : undefined
        );
        if (!res.success) throw new Error(res.error || 'No se pudo cerrar el turno');

        // El cierre remoto y el metadata del turno son confirmaciones separadas.
        // Guardamos el metadata después del cierre para que Reportes pueda reconstruir
        // descuadres/liquidaciones incluso después de reiniciar el dispositivo.
        const metadataOk = await pushCashSessionMetadataToSupabase(session);
        if (!metadataOk) throw new Error('El cierre fue confirmado, pero el metadata del turno aún no pudo sincronizarse.');

        // La liquidación salarial debe persistirse en la misma sincronización
        // del cierre. Esto hace que una comisión porcentual no quede solo en
        // memoria/localStorage.
        const shouldPersistSalary = await hasPayrollEmployeeForSettlement(recalculatedSettlement);
        if (shouldPersistSalary) {
          const salaryOk = await pushSalarySettlementToSupabase(recalculatedSettlement, { employeeEligibilityChecked: true });
          if (!salaryOk) throw new Error('El cierre fue confirmado, pero la liquidación salarial aún no pudo sincronizarse.');
        } else {
          // A user who operates as company admin is not an employee/payroll row.
          // Keep the cash close successful and remove any local pseudo-payroll entry.
          useStore.setState(state => ({
            salarySettlements: (state.salarySettlements || []).filter(
              (entry: any) => entry.sessionId !== session.id
            )
          }));
        }
        return true;
      }
      if (session.__operation === 'open' || String(item.actionId).startsWith('cash-open:')) {
        const res = await callOpenSessionRPCWithId(session);
        if (res.success) {
          // Reconcile the optimistic local turn number with the authoritative
          // number assigned by Supabase. The server owns the global sequence.
          if (res.data?.turn_number != null) {
            useStore.setState(state => ({
              cashSessions: (state.cashSessions || []).map(s =>
                s.id === session.id ? { ...s, turnNumber: Number(res.data.turn_number) } : s
              ),
              lastTurnNumber: Math.max(state.lastTurnNumber || 0, Number(res.data.turn_number) || 0)
            }));
          }
          return true;
        }
        throw new Error(res.error || 'No se pudo abrir el turno en Supabase');
      }
      // Un snapshot nunca debe reabrir ni cerrar un turno por accidente.
      // Apertura/cierre/cancelación tienen sus propias operaciones. Aquí solo
      // reconciliamos metadatos de una sesión ya existente.
      const { data: remoteSession, error: remoteReadError } = await supabase
        .from('cash_sessions')
        .select('id,status,closed_at,deleted_at,deleted_by,delete_reason')
        .eq('id', session.id)
        .maybeSingle();
      if (remoteReadError) throw remoteReadError;

      if (remoteSession && remoteSession.status !== 'open' && session.status === 'open') {
        // El servidor ya tiene la autoridad final (cerrado/cancelado). El
        // snapshot local quedó obsoleto; se descarta sin reabrir el turno.
        return true;
      }

      // Un snapshot administrativo solo cambia metadata. Usamos el RPC
      // protegido para no depender del UPDATE de cash_sessions bajo RLS.
      const synced = await pushCashSessionMetadataToSupabase(session);
      if (!synced) throw new Error('El snapshot del turno no fue confirmado en Supabase.');
      await syncLegacySessionMovements();
      return true;
    }
    case 'audit_start': {
      const d = data;
      const res = await (await import('../supabaseSync')).callStartInventoryAuditRPC(
        d.id, d.branchId, d.userId, d.mode || 'cycle_count', d.blindCount === true, d.notes || ''
      );
      if (!res.success) throw new Error(res.error || 'No se pudo iniciar la auditoría');
      if (res.data?.already_exists && res.data?.audit_id && res.data.audit_id !== d.id) {
        useStore.setState(state => ({
          inventoryAudits: state.inventoryAudits.filter(a => a.id !== d.id)
        }));
        useStore.getState().addNotification('La auditoría offline no pudo abrirse porque ya existe otra auditoría activa en esta sucursal.', 'warning');
        throw new PermanentSyncError('Ya existe otra auditoría activa para esta sucursal.');
      }
      return true;
    }
    case 'audit_recount': {
      const d = data;
      const res = await (await import('../supabaseSync')).callRequestInventoryAuditRecountRPC(d.id, d.userId, d.notes || '');
      if (!res.success) throw new Error(res.error || 'No se pudo solicitar el recuento');
      return true;
    }
    case 'audit_approve': {
      const d = data;
      const res = await (await import('../supabaseSync')).callApproveInventoryAuditRPC(d.id, d.userId, d.notes || '');
      if (!res.success) throw new Error(res.error || 'No se pudo aprobar la auditoría');
      return true;
    }
    case 'audit_delete': {
      const id = String(data?.id || '');
      if (!id) throw new PermanentSyncError('Eliminación de auditoría sin ID');
      const res = await (await import('../supabaseSync')).callDeleteInventoryAuditRPC(id);
      if (!res.success) throw new Error(res.error || 'No se pudo eliminar la auditoría');
      const { clearAuditPendingDeletion } = await import('../../store/utils/mergeInventoryAudits');
      clearAuditPendingDeletion(id);
      return true;
    }
    case 'branch_delete': {
      const id = String(data?.id || '');
      if (!id) throw new PermanentSyncError('Eliminación de almacén sin ID');
      const ok = await deleteBranchFromSupabase(id);
      if (!ok) throw new Error('No se pudo sincronizar la desactivación del almacén.');
      return true;
    }
    case 'category_delete': {
      const id = String(data?.id || '');
      if (!id) throw new PermanentSyncError('Eliminación de categoría sin ID');
      const ok = await deleteCategoryFromSupabase(id);
      if (!ok) throw new Error('No se pudo sincronizar la desactivación de la categoría.');
      return true;
    }
    case 'supplier_delete': {
      const id = String(data?.id || '');
      if (!id) throw new PermanentSyncError('Eliminación de proveedor sin ID');
      const ok = await deleteSupplierFromSupabase(id);
      if (!ok) throw new Error('No se pudo sincronizar la eliminación del proveedor.');
      return true;
    }
    case 'bank_internal_transfer': {
      const res = await callBankInternalTransferRPC(data as any);
      if (!res.success) throw new Error(res.error || 'No se pudo sincronizar la transferencia bancaria interna.');
      return true;
    }
    case 'bank_internal_transfer_delete': {
      const res = await callDeleteBankInternalTransferRPC(String(data?.operationId || ''));
      if (!res.success) throw new Error(res.error || 'No se pudo eliminar la transferencia bancaria interna.');
      return true;
    }
    case 'bank_transaction_delete': {
      const res = await callDeleteBankTransactionRPC(String(data?.id || ''));
      if (!res.success) throw new Error(res.error || 'No se pudo eliminar el movimiento bancario.');
      return true;
    }
    case 'inventory': {
      // `pushInventoryToSupabase` devuelve `false` (transitorio) o un objeto de
      // fallo con `errorCode` cuando el RPC rechazó la operación.
      const res = await pushInventoryToSupabase(data as any);
      const failure = asInventoryRejection(res);
      if (failure && typeof failure === 'object' && failure.success === false) {
        // Un rechazo permanente (almacén/producto dados de baja) no puede
        // prosperar reintentando: sale de "restantes" como fallo definitivo.
        if (isPermanentSyncRejection({ code: failure.errorCode, message: failure.error, type: item.type })) {
          return terminalInventoryRejection(failure, item, 'No se pudo sincronizar el stock pendiente.');
        }
        throw new Error(describeSyncFailure(failure.error || 'No se pudo sincronizar el stock pendiente.', item.type));
      }
      if (res === false) throw new Error('No se pudo sincronizar el stock pendiente.');
      return true;
    }
    case 'inventory_adjustment': {
      const res = await applyInventoryAdjustmentToSupabase(data as any);
      if (!res.success) {
        if (res.conflict) {
          await useStore.getState().refreshBranchInventory();
          throw new PermanentSyncError(describeSyncFailure(res.error || '', item.type));
        }
        // `invalid_warehouse`/`invalid_product`... son definitivos: el almacén se
        // dio de baja y ningún reintento lo va a resolver.
        const rejection = asInventoryRejection(res) || {};
        if (isPermanentSyncRejection({ code: rejection.errorCode, message: rejection.error, type: item.type })) {
          return terminalInventoryRejection(rejection, item, 'No se pudo sincronizar el ajuste de inventario.');
        }
        throw new Error(describeSyncFailure(res.error || 'No se pudo sincronizar el ajuste de inventario.', item.type));
      }
      if (Number.isFinite(Number(res.data?.quantity))) {
        useStore.setState(state => ({
          inventory: state.inventory.map(item =>
            item.productId === data.productId &&
            item.branchId === data.branchId &&
            (item.variantLabel || '') === (data.variantLabel || '')
              ? { ...item, quantity: Number(res.data.quantity) }
              : item
          )
        }));
      }
      return true;
    }
    case 'inventory_reconcile': {
      const res = await reconcileInventoryToSupabase(data as any);
      if (!res.success) {
        if (res.conflict) {
          await useStore.getState().refreshBranchInventory();
          throw new PermanentSyncError(describeSyncFailure(res.error || '', item.type));
        }
        // El alta de la operación en `mutations.reconcileInventoryToSupabase` ya
        // reencoló el payload al fallar; si además el RPC devolvió un rechazo
        // permanente, dejar el ítem "failed" lo condenaba a reintentar para
        // siempre ("2 restantes"). Se convierte en conflicto definitivo.
        const rejection = asInventoryRejection(res) || {};
        if (isPermanentSyncRejection({ code: rejection.errorCode, message: rejection.error, type: item.type })) {
          return terminalInventoryRejection(rejection, item, 'No se pudo sincronizar la reconciliación de inventario.');
        }
        throw new Error(describeSyncFailure(res.error || 'No se pudo sincronizar la reconciliación de inventario.', item.type));
      }
      if (Number.isFinite(Number(res.data?.quantity))) {
        useStore.setState(state => ({
          inventory: state.inventory.map(item =>
            item.productId === data.productId &&
            item.branchId === data.branchId &&
            (item.variantLabel || '') === (data.variantLabel || '')
              ? { ...item, quantity: Number(res.data.quantity), minQuantity: data.minQuantity ?? item.minQuantity }
              : item
          )
        }));
      }
      return true;
    }
    case 'transfer': {
      const res = await callTransferInventoryRPC(data as any);
      if (!res.success) throw new Error(res.error || 'No se pudo sincronizar la transferencia de inventario.');
      const results = await Promise.all([
        pullBranchInventoryFromSupabase(data.fromBranchId),
        pullBranchInventoryFromSupabase(data.toBranchId),
        pullTransferHistoryFromSupabase()
      ]);
      if (!results[0].success || !results[1].success || !results[2].success) {
        throw new Error('Transferencia confirmada, pero no se pudo reconciliar el inventario y el historial. Se conservará en cola para verificarlo.');
      }
      replaceWarehousesInventory(
        [data.fromBranchId, data.toBranchId],
        [...(results[0].inventory || []), ...(results[1].inventory || [])]
      );
      useStore.setState(state => {
        const remote = results[2].transfers || [];
        const operationId = String(data.operationId || item.actionId || '').replace(/^transfer:/, '');
        const pendingOther = (state.transfers || []).filter((t: any) =>
          String(t.operationId || t.id) !== operationId && t.status === 'pending' &&
          !remote.some((r: any) => String(r.operationId || r.id) === String(t.operationId || t.id))
        );
        return { transfers: applyTransferStatusOverrides([...pendingOther, ...remote]) };
      });
      return true;
    }
    case 'transfer_bulk': {
      const res = await callTransferInventoryBulkRPC(data as any);
      if (!res.success) {
        const allPermanent = res.failedItems.length > 0 &&
          res.failedItems.every(failure => isPermanentSyncFailure(failure.errorCode, failure.error));
        // Un lote parcialmente aplicado nunca se descarta: las operaciones ya
        // confirmadas son idempotentes y las pendientes deben reintentarse.
        if (!res.partial && allPermanent) {
          throw new PermanentSyncError(res.error || 'El traslado múltiple fue rechazado por el servidor.');
        }
        throw new Error(res.error || 'No se pudo sincronizar el traslado múltiple.');
      }
      const results = await Promise.all([
        pullBranchInventoryFromSupabase(data.fromBranchId),
        pullBranchInventoryFromSupabase(data.toBranchId),
        pullTransferHistoryFromSupabase()
      ]);
      if (!results[0].success || !results[1].success || !results[2].success) {
        throw new Error('Traslado confirmado, pero no se pudo reconciliar el inventario y el historial. Se conservará en cola para verificarlo.');
      }
      replaceWarehousesInventory(
        [data.fromBranchId, data.toBranchId],
        [...(results[0].inventory || []), ...(results[1].inventory || [])]
      );
      useStore.setState(state => {
        const remote = results[2].transfers || [];
        const queuedOperationIds = new Set((data.items || []).map((entry: any) => String(entry.operationId || '')));
        const pendingOther = (state.transfers || []).filter((t: any) =>
          !queuedOperationIds.has(String(t.operationId || t.id)) && t.status === 'pending' &&
          !remote.some((r: any) => String(r.operationId || r.id) === String(t.operationId || t.id))
        );
        return { transfers: [...pendingOther, ...remote] };
      });
      return true;
    }
    case 'transfer_receive': {
      const ids = Array.isArray(data?.operationIds)
        ? data.operationIds.map((id: any) => String(id || '')).filter(Boolean)
        : [];
      if (!ids.length) throw new PermanentSyncError('Recepción de traslado sin operaciones.');
      // Clasifica el resultado de cada operación: los errores terminales
      // (la nube ya resolvió el traslado) NO se reintentan: la reconciliación
      // canónica de abajo trae el estado y el stock reales. Solo un fallo
      // transitorio conserva el ítem en cola (throw → reintento).
      const cancelledIds: string[] = [];
      const settledIds: string[] = [];
      const retryableIds: string[] = [];
      for (const id of ids) {
        const res = await callReceiveTransferRPC(id);
        if (res.success) {
          settledIds.push(id);
        } else {
          const kind = classifyTransferResolutionError(res.error || '', res.errorCode);
          if (kind === 'cancelled') {
            settledIds.push(id);
            cancelledIds.push(id);
          } else if (kind === 'not_found' || kind === 'not_in_transit') {
            // La nube no conoce la operación (o ya salió de tránsito): se
            // resuelve localmente para que no quede accionable para siempre.
            settledIds.push(id);
          } else if (kind === 'retriable') {
            retryableIds.push(id);
          }
        }
      }
      if (retryableIds.length) {
        throw new Error('Recepción pendiente: la nube no confirmó ' + retryableIds.length + ' operación(es). Se reintentará.');
      }
      // Cada resolución terminal queda registrada: si la fila (o su sombra
      // legacy) reaparece en tránsito, los merges la fuerzan al estado real.
      if (settledIds.length) {
        registerTransferStatusOverrides(settledIds.filter(id => !cancelledIds.includes(id)), 'completed');
      }
      if (cancelledIds.length) registerTransferStatusOverrides(cancelledIds, 'cancelled');
      if (settledIds.length) {
        useStore.setState(state => {
          // Sin crédito local: la nube ya movió el stock (o el traslado no
          // existe); el pull de inventario de abajo aplica la verdad canónica.
          const received = settleTransferRows(
            state.transfers || [],
            state.inventory || [],
            settledIds.filter(id => !cancelledIds.includes(id)),
            'completed',
            { creditStock: false, creditSide: 'toBranchId' }
          );
          const cancelled = settleTransferRows(
            received.transfers,
            received.inventory,
            cancelledIds,
            'cancelled',
            { creditStock: false, creditSide: 'toBranchId' }
          );
          return { transfers: cancelled.transfers, inventory: cancelled.inventory };
        });
      }
      const branchIds: string[] = Array.from(new Set<string>(
        (Array.isArray(data?.rows) ? data.rows : []).map((row: any): string => String(row?.branchId || '')).filter(Boolean)
      ));
      if (branchIds.length) {
        const results = await Promise.all(branchIds.map(branchId => pullBranchInventoryFromSupabase(branchId)));
        if (results.some(result => !result.success)) {
          throw new Error('Recepción confirmada, pero no se pudo reconciliar el inventario. Se conservará en cola para verificarlo.');
        }
        replaceWarehousesInventory(branchIds, results.flatMap(result => result.inventory || []));
      }
      const history = await pullTransferHistoryFromSupabase();
      if (!history.success) {
        throw new Error('Recepción confirmada, pero no se pudo actualizar el historial de transferencias.');
      }
      useStore.setState(state => {
        const localTransfers = filterLocalTransfers(state.transfers || [], history.transfers);
        return { transfers: applyTransferStatusOverrides([...localTransfers, ...history.transfers]) };
      });
      return true;
    }
    case 'transfer_cancel': {
      const ids = Array.isArray(data?.operationIds)
        ? data.operationIds.map((id: any) => String(id || '')).filter(Boolean)
        : [];
      if (!ids.length) throw new PermanentSyncError('Cancelación de traslado sin operaciones.');
      const settledIds: string[] = [];
      const resolvedIds: string[] = [];
      const retryableIds: string[] = [];
      for (const id of ids) {
        const res = await callCancelTransferRPC(id);
        if (res.success) {
          settledIds.push(id);
        } else {
          const kind = classifyTransferResolutionError(res.error || '', res.errorCode);
          if (kind === 'not_found') {
            settledIds.push(id);
          } else if (kind === 'not_in_transit') {
            // La nube ya resolvió el traslado (p. ej. posted de una sola
            // fase): no admite cancelación; se cierra como recibido sin
            // mover stock local.
            settledIds.push(id);
            resolvedIds.push(id);
          } else if (kind === 'retriable') {
            retryableIds.push(id);
          }
        }
      }
      if (retryableIds.length) {
        throw new Error('Cancelación pendiente: la nube no confirmó ' + retryableIds.length + ' operación(es). Se reintentará.');
      }
      const cancelledIds = settledIds.filter(id => !resolvedIds.includes(id));
      if (cancelledIds.length) registerTransferStatusOverrides(cancelledIds, 'cancelled');
      if (resolvedIds.length) registerTransferStatusOverrides(resolvedIds, 'completed');
      if (settledIds.length) {
        useStore.setState(state => {
          const cancelled = settleTransferRows(
            state.transfers || [],
            state.inventory || [],
            cancelledIds,
            'cancelled',
            { creditStock: false, creditSide: 'fromBranchId' }
          );
          const resolved = settleTransferRows(
            cancelled.transfers,
            cancelled.inventory,
            resolvedIds,
            'completed',
            { creditStock: false, creditSide: 'fromBranchId' }
          );
          return { transfers: resolved.transfers, inventory: resolved.inventory };
        });
      }
      const branchIds: string[] = Array.from(new Set<string>(
        (Array.isArray(data?.rows) ? data.rows : []).map((row: any): string => String(row?.branchId || '')).filter(Boolean)
      ));
      if (branchIds.length) {
        const results = await Promise.all(branchIds.map(branchId => pullBranchInventoryFromSupabase(branchId)));
        if (results.some(result => !result.success)) {
          throw new Error('Cancelación confirmada, pero no se pudo reconciliar el inventario. Se conservará en cola para verificarlo.');
        }
        replaceWarehousesInventory(branchIds, results.flatMap(result => result.inventory || []));
      }
      const history = await pullTransferHistoryFromSupabase();
      if (!history.success) {
        throw new Error('Cancelación confirmada, pero no se pudo actualizar el historial de transferencias.');
      }
      useStore.setState(state => {
        const localTransfers = filterLocalTransfers(state.transfers || [], history.transfers);
        return { transfers: applyTransferStatusOverrides([...localTransfers, ...history.transfers]) };
      });
      return true;
    }
    case 'supplier_receive': {
      const res = await callReceiveSupplierOrderRPC(String(data?.id || ''), String(data?.userId || ''));
      if (!res.success) throw new Error(res.error || 'No se pudo recibir la orden de compra.');
      await reconcileSupplierReceiveCanonical(supabase, String(data?.id || ''));
      return true;
    }
    case 'audit_complete': {
      const res = await callSaveInventoryAuditCountRPC(
        String(data?.id || ''),
        String(data?.userId || ''),
        Array.isArray(data?.items) ? data.items : [],
        data?.notes || ''
      );
      if (!res.success) throw new Error(res.error || 'No se pudo sincronizar el conteo de auditoría.');
      return true;
    }
    case 'return': {
      const returnItem = data as ReturnItem;
      const ok = await pushReturnToSupabase(returnItem);
      if (!ok) throw new Error('No se pudo sincronizar la devolución pendiente.');
      const refundOk = await pushReturnRefundToSupabase(returnItem);
      if (!refundOk) throw new Error('No se pudo sincronizar el reembolso de la devolución.');
      return true;
    }
    case 'salary_settlement': {
      const settlement = data as any;
      const hasEmployee = await hasPayrollEmployeeForSettlement(settlement);
      if (!hasEmployee) {
        // A prior version queued admin sessions as salary settlements. They
        // are now intentionally acknowledged and removed from the outbox.
        useStore.setState(state => ({
          salarySettlements: (state.salarySettlements || []).filter(
            (entry: any) => entry.sessionId !== settlement.sessionId
          )
        }));
        return true;
      }
      const ok = await pushSalarySettlementToSupabase(settlement, { employeeEligibilityChecked: true });
      if (!ok) throw new Error('No se pudo sincronizar la liquidación pendiente.');
      return true;
    }
    case 'customer': {
      const customer = data as Customer;
      const { companyId } = await getActiveTenant();
      const { error } = await supabase.from('customers').upsert({
        id: customer.id,
        company_id: companyId,
        name: customer.name,
        phone: customer.phone || null,
        email: customer.email || null,
        tax_id: customer.taxId || null,
        active: true
      }, { onConflict: 'id' });
      if (error) throw error;
      return true;
    }
    case 'customer_delete': {
      const { companyId } = await getActiveTenant();
      const { error } = await supabase.from('customers').update({ active: false }).eq('id', data.id).eq('company_id', companyId);
      if (error) throw error;
      return true;
    }
    case 'branch': {
      const ok = await pushBranchToSupabase(data as any);
      if (!ok) throw new Error('No se pudo sincronizar el almacén pendiente.');
      return true;
    }
    case 'category': {
      const category = data as any;
      const { companyId } = await getActiveTenant();
      const categoryId = String(category?.id || '');
      const categoryName = String(category?.name || '').trim();
      if (!categoryId || !categoryName) throw new PermanentSyncError('Categoría offline incompleta.');

      // Categories are unique by both id and (company_id, name). If a prior
      // failed attempt or a legacy inactive category already owns this name,
      // reuse its canonical ID instead of endlessly retrying a duplicate insert.
      const { data: byId, error: idError } = await supabase
        .from('categories').select('id,name').eq('company_id', companyId).eq('id', categoryId).maybeSingle();
      if (idError) throw idError;
      if (byId?.id) {
        const { error } = await supabase.from('categories')
          .update({ name: categoryName, parent_id: null, active: true, updated_at: new Date().toISOString() })
          .eq('company_id', companyId).eq('id', categoryId);
        if (error) throw error;
        return true;
      }

      const { data: byName, error: nameError } = await supabase
        .from('categories').select('id,name').eq('company_id', companyId).eq('name', categoryName).maybeSingle();
      if (nameError) throw nameError;
      if (!byName?.id) {
        const { error } = await supabase.from('categories').insert({
          id: categoryId, company_id: companyId, name: categoryName, parent_id: null, active: true
        });
        if (error) throw error;
        return true;
      }

      const canonicalId = String(byName.id);
      const { error: activateError } = await supabase.from('categories')
        .update({ active: true, updated_at: new Date().toISOString() })
        .eq('company_id', companyId).eq('id', canonicalId);
      if (activateError) throw activateError;

      // Keep product records and pending product writes pointing at the
      // canonical category ID; otherwise product creation fails with a foreign
      // key even after the category itself was successfully recovered.
      useStore.setState(state => ({
        categories: (state.categories || []).map((entry: any) =>
          String(entry.id) === categoryId ? { ...entry, id: canonicalId, isActive: true } : entry
        ),
        products: (state.products || []).map((entry: any) =>
          String(entry.categoryId || '') === categoryId ? { ...entry, categoryId: canonicalId } : entry
        )
      }));
      const queued = getOfflineQueue().map((entry: any) =>
        entry.type === 'product' && String(entry.data?.categoryId || '') === categoryId
          ? { ...entry, data: { ...entry.data, categoryId: canonicalId } }
          : entry
      );
      setOfflineQueueMemory(queued);
      await persistOfflineQueueSnapshot(queued);
      return true;
    }
    case 'product_delete': {
      const productId = String(data?.id || '');
      if (!productId) throw new PermanentSyncError('Eliminación de producto sin ID');
      const ok = await deleteProductFromSupabase(productId);
      if (!ok) throw new Error('No se pudo confirmar la eliminación del producto en Supabase');
      return true;
    }
    case 'product': {
      try {
        const ok = await pushProductToSupabase(data as any, { queueOnTransientFailure: false });
        if (!ok) throw new Error('No se pudo sincronizar el producto pendiente: la conexión todavía no está disponible.');
        return true;
      } catch (error: any) {
        const detail = String(error?.message || 'No se pudo sincronizar el producto pendiente.');
        if (error?.permanent) {
          throw new PermanentSyncError(detail);
        }
        throw error;
      }
    }
    case 'user_delete': {
      const ok = await deleteUserFromSupabase(String(data?.id || ''));
      if (!ok) throw new Error('No se pudo sincronizar el retiro del empleado pendiente.');
      return true;
    }
    case 'user': {
      const ok = await pushUserToSupabase(data as any);
      if (!ok) throw new Error('No se pudo sincronizar el empleado pendiente.');
      return true;
    }
    case 'currency_rate': {
      const ok = await pushCurrencyToSupabase(data as any, { queueOnFailure: false });
      if (!ok) throw new Error(`No se pudo sincronizar la tasa ${String((data as any)?.code || '')} pendiente.`);
      return true;
    }
    case 'currency': {
      const ok = await pushCurrencyToSupabase(data as any, { queueOnFailure: false });
      if (!ok) throw new Error(`No se pudo sincronizar la tasa ${String((data as any)?.code || '')} pendiente.`);
      return true;
    }
    case 'warranty': {
      const ok = await pushWarrantyToSupabase(data as any);
      if (!ok) throw new Error('No se pudo sincronizar la garantía pendiente.');
      return true;
    }
    case 'time_shift': {
      const ok = await pushTimeShiftToSupabase(data as any);
      if (!ok) throw new Error('No se pudo sincronizar el turno de trabajo pendiente.');
      return true;
    }
    case 'quote': {
      const ok = await pushQuoteToSupabase(data as any);
      if (!ok) throw new Error('No se pudo sincronizar la cotización pendiente.');
      return true;
    }
    case 'bank_card_delete': {
      const ok = await deleteBankCardFromSupabase(String(data?.id || ''));
      if (!ok) throw new Error('No se pudo sincronizar la eliminación de la cuenta bancaria.');
      return true;
    }
    case 'quote_delete': {
      const ok = await deleteQuoteFromSupabase(String(data?.id || ''));
      if (!ok) throw new Error('No se pudo sincronizar la eliminación de la cotización.');
      return true;
    }
    case 'bank_card': {
      const bankCard = data as any;
      // Los cambios de nombre/dígitos/estado no deben tocar el saldo remoto.
      const ok = bankCard?.__metadata_only
        ? await updateBankCardMetadataToSupabase(bankCard)
        : await pushBankCardToSupabase(bankCard);
      if (!ok) throw new Error('No se pudo sincronizar la cuenta bancaria pendiente.');
      return true;
    }
    case 'bank_card_balance': {
      const d = data;
      const synced = await setBankCardBalanceToSupabase(
        d.id,
        Number(d.expectedBalance) || 0,
        Math.max(0, Number(d.newBalance) || 0)
      );
      if (!synced) {
        await reconcileBankCanonical();
        throw new PermanentSyncError('Conflicto de saldo bancario: otro movimiento cambió el saldo antes del ajuste.');
      }
      return true;
    }
    case 'bank_transaction': {
      const d = data;
      if (d.__operation === 'delete') {
        const res = await callDeleteBankTransactionRPC(d.id);
        if (!res.success) {
          const code = String(res.errorCode || '');
          if (isPermanentSyncFailure(code, res.error)) {
            await reconcileBankCanonical();
            throw new PermanentSyncError(res.error || 'No se pudo eliminar el movimiento bancario');
          }
          throw new Error(res.error || 'No se pudo eliminar el movimiento bancario');
        }
        return true;
      }
      // Un ingreso generado por una venta nunca se procesa solo. Aunque su
      // dependencia haya quedado marcada como conflict, verificamos de nuevo
      // que la venta exista y siga válida en Supabase antes del banco.
      if (!KNOWN_BANK_TRANSACTION_TYPES.has(String(d.type))) {
        await reconcileBankCanonical();
        throw new PermanentSyncError(
          'El movimiento bancario tiene un tipo no reconocido. Revísalo en Bancos y vuelve a registrarlo.'
        );
      }
      if (d.transactionId) {
        const { data: sale, error: saleError } = await supabase
          .from('sales')
          .select('id,status')
          .eq('id', d.transactionId)
          .maybeSingle();
        if (saleError) throw saleError;
        if (!sale || sale.status !== 'completed') {
          throw new Error('La venta asociada todavía no está confirmada en Supabase; el movimiento bancario permanece pendiente.');
        }
      }
      const res = await callProcessBankTransactionRPC(d);
      if (!res.success) {
        const code = String(res.errorCode || '');
        if (isPermanentSyncFailure(code, res.error)) {
          await reconcileBankCanonical();
          throw new PermanentSyncError(res.error || 'No se pudo sincronizar el movimiento bancario');
        }
        throw new Error(res.error || 'No se pudo sincronizar el movimiento bancario');
      }
      return true;
    }
    case 'supplier': {
      const ok = await pushSupplierToSupabase(data as any);
      if (!ok) throw new Error('No se pudo sincronizar el proveedor pendiente.');
      return true;
    }
    case 'supplier_order': {
      const ok = await pushSupplierOrderToSupabase(data as any);
      if (!ok) throw new Error('No se pudo sincronizar la orden de compra pendiente.');
      return true;
    }
    case 'inventory_audit': {
      const ok = await pushInventoryAuditToSupabase(data as any);
      if (!ok) throw new Error('No se pudo sincronizar la auditoría de inventario pendiente.');
      return true;
    }
    case 'transaction': {
      const transaction = data as Transaction;
      const res = await callProcessTransactionRPC(transaction);
      if (!res.success) {
        // Solo códigos de negocio explícitamente irreversibles se consideran
        // conflictos permanentes. Un timeout, 5xx, PostgREST o pérdida de
        // conexión debe volver a intentarse aunque incluya metadata de error.
        const errorText = String(res.error || '');
        const recoverableInfrastructureError =
          /variant_stock_record_missing/i.test(errorText) ||
          /stock_record_missing/i.test(errorText) ||
          /permission denied for function plan_entity_limit_ok/i.test(errorText) ||
          /permission denied for table compensation_settings/i.test(errorText) ||
          /no unique or exclusion constraint matching the ON CONFLICT specification/i.test(errorText);
        const permanentCodes = new Set(['P0001','23503','23505','23502','23514','42501','42883','22P02','22003','22007','IDEMPOTENCY_CONFLICT']);
        if (res.errorCode && permanentCodes.has(String(res.errorCode)) && !recoverableInfrastructureError) {
          // La venta se cobró físicamente antes de este rechazo. Eliminarla del
          // historial descuadraría el turno y borraría el rastro del dinero, así
          // que se conserva marcada para revisión y reembolso manual.
          const rejectedAt = new Date().toISOString();
          const rejectedReason = res.error || 'La venta fue rechazada por el servidor.';
          useStore.setState(state => ({
            transactions: (state.transactions || []).map(t => t.id === transaction.id
              ? {
                  ...t,
                  offlinePending: false,
                  syncRejected: true,
                  syncRejectedAt: rejectedAt,
                  syncRejectedReason: rejectedReason,
                  notes: t.notes ? `${t.notes} · SINCRONIZACIÓN RECHAZADA: ${rejectedReason}` : `SINCRONIZACIÓN RECHAZADA: ${rejectedReason}`
                }
              : t)
          }));

          // Las garantías dependientes no pueden existir en el servidor sin la
          // venta, pero se conservan localmente como registro de lo entregado.
          // El descarte deja rastro: nunca desaparece una operación en silencio.
          for (const queued of getOfflineQueue()) {
            if (queued.type === 'warranty' && queued.data?.transactionId === transaction.id) {
              addSyncLog({
                level: 'warning',
                source: 'offline_queue',
                title: 'Garantía retirada de la cola junto a su venta rechazada',
                details: 'La venta fue rechazada de forma definitiva, así que la garantía no puede registrarse en la nube. Se conserva en el historial local de la venta.',
                entityType: 'warranty',
                actionId: queued.actionId
              });
              removeFromOfflineQueue(queued.id);
            }
          }

          // Recuperar el inventario real de la sucursal elimina el descuento
          // optimista que se aplicó mientras el dispositivo estaba offline.
          try {
            const branchId = transaction.branchId;
            if (branchId) {
              const inventoryRes = await pullBranchInventoryFromSupabase(branchId);
              if (inventoryRes.success) {
                useStore.setState(state => ({
                  inventory: [
                    ...(state.inventory || []).filter(item => item.branchId !== branchId),
                    ...inventoryRes.inventory
                  ]
                }));
              }
            }
            await useStore.getState().refreshBranchOperationalData();
          } catch (refreshError) {
            console.warn('[transaction] No se pudo reconciliar el estado local tras rechazo definitivo:', refreshError);
          }

          useStore.getState().addNotification(
            'Venta offline rechazada por el servidor: se conserva en el historial para revisión.',
            'error',
            `${res.error || 'Revisa inventario, datos del producto o las reglas de la venta.'} El efectivo cobrado sigue en caja; anula o reembolsa la venta manualmente.`
          );
          throw new PermanentSyncError(res.error || 'La venta fue rechazada por Supabase');
        }
        throw new Error(res.error || 'No se pudo sincronizar la venta');
      }

      // Confirmamos la fila en Supabase antes de retirar la operación de
      // IndexedDB, pero esa relectura es diagnóstica: el RPC ya confirmó el
      // cobro, así que un fallo aquí solo deja una advertencia (ver abajo).
      const isUuid = (value: unknown) =>
        typeof value === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
      const remoteSaleId =
        [res.data?.remote_id, transaction.remoteId, transaction.id].find((candidate) => isUuid(candidate)) || null;

      const persistedQuery = remoteSaleId
        ? supabase.from('sales').select('id,status,total,warehouse_id').eq('id',remoteSaleId).maybeSingle()
        : Promise.resolve({data:null,error:null});
      // A partir de aquí el cobro YA está confirmado. La relectura y la
      // reconciliación de inventario son verificación posterior: si fallan, el
      // ítem no puede volver a la cola ni convertirse en un error de cobro en el
      // POS (el cajero veía "Failed to fetch" después de una venta correcta).
      // Se registra una advertencia y la conciliación normal lo reintenta sola.
      let persisted: { id?: string; status?: string; warehouse_id?: string | null } | null = null;
      let verificationWarning: string | null = null;
      try {
        const { data, error: verifyError } = await persistedQuery;
        if (verifyError) throw verifyError;
        persisted = data || null;
        if (!persisted || persisted.status !== 'completed') {
          verificationWarning = 'la relectura no devolvió la venta como completada';
        }
      } catch (verifyError) {
        verificationWarning = 'la relectura de la venta no pudo completarse';
        console.warn('[transaction] Venta confirmada; verificación posterior no disponible:', verifyError);
      }
      if (verificationWarning) {
        addSyncLog({
          level: 'warning',
          source: 'offline_queue',
          title: 'Venta confirmada sin verificación posterior',
          details: `${verificationWarning}; el cobro se conserva y la conciliación la revisará en segundo plano.`,
          entityType: 'transaction',
          actionId: item.actionId
        });
      }

      // Al reintentar tras una caída, la RPC puede haber confirmado la venta
      // antes de que la tablet muriera. El replay debe restaurar el inventario
      // local desde el servidor y no volver a confiar en el snapshot offline.
      const branchId = persisted?.warehouse_id || transaction.branchId;
      if (branchId) {
        try {
          const inventoryRes = await pullBranchInventoryFromSupabase(branchId);
          if (inventoryRes.success) {
            useStore.setState(state => ({
              inventory: [
                ...(state.inventory || []).filter(item => item.branchId !== branchId),
                ...inventoryRes.inventory
              ]
            }));
          } else {
            console.warn('[transaction] Venta confirmada; inventario local se reconciliará después:', inventoryRes.message);
          }
        } catch (inventoryError) {
          console.warn('[transaction] Venta confirmada; no se pudo reconciliar el inventario ahora:', inventoryError);
        }
      }

      // La venta ya está confirmada en Supabase: quitar la marca local pendiente
      // antes de retirar su operación del outbox.
      useStore.setState(state => {
        const exists = (state.transactions || []).some(t => t.id === transaction.id);
        return {
          transactions: exists
            ? (state.transactions || []).map(t => t.id === transaction.id ? { ...t, ...transaction, ...(persisted?.id ? { remoteId: persisted.id } : {}), offlinePending: false } : t)
            : [{ ...transaction, ...(persisted?.id ? { remoteId: persisted.id } : {}), offlinePending: false }, ...(state.transactions || [])]
        };
      });
      return true;
    }
    case 'void_transaction': {
      const { companyId } = await getActiveTenant();
      const localSaleId = String(data.remoteId || data.remote_id || data.id || '');
      const remoteSaleId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(localSaleId)
        ? localSaleId
        : await stableLegacySaleUuid(companyId, localSaleId);
      const res = await callVoidTransactionRPC(remoteSaleId, data.userId, data.reason || 'Anulación de venta');
      if (!res.success) {
        const code = String(res.errorCode || '');
        if (isPermanentSyncFailure(code, res.error)) {
          throw new PermanentSyncError(res.error || 'La anulación de la venta fue rechazada permanentemente.');
        }
        throw new Error(res.error || 'No se pudo anular la venta');
      }

      const { data: persistedVoid, error: voidReadError } = await supabase
        .from('sales')
        .select('id,status,warehouse_id')
        .eq('id', remoteSaleId)
        .maybeSingle();
      if (voidReadError) throw voidReadError;
      if (!persistedVoid || !['voided','refunded'].includes(persistedVoid.status)) {
        throw new Error('Supabase no confirmó la anulación de la venta');
      }
      if (persistedVoid.warehouse_id) {
        // Conciliación posterior a la anulación confirmada: nunca devuelve el
        // ítem a la cola por un fallo de red en la lectura de inventario.
        try {
          const inventoryRes = await pullBranchInventoryFromSupabase(persistedVoid.warehouse_id);
          if (inventoryRes.success) replaceWarehouseInventory(persistedVoid.warehouse_id, inventoryRes.inventory);
          else console.warn('[void_transaction] Anulación confirmada; inventario se reconciliará después:', inventoryRes.message);
        } catch (inventoryError) {
          console.warn('[void_transaction] Anulación confirmada; no se pudo reconciliar el inventario ahora:', inventoryError);
        }
      }
      await reconcileBankCanonical();
      return true;
    }
    case 'return_complete': {
      const { companyId } = await getActiveTenant();
      const localReturnId = String(data.remoteId || data.remote_id || data.id || '');
      const remoteReturnId = await stableOfflineEntityUuid(companyId, 'return', localReturnId);
      const res = await callCompleteReturnRPC(remoteReturnId, data.userId);
      if (!res.success) {
        const code = String(res.errorCode || '');
        if (isPermanentSyncFailure(code, res.error)) {
          throw new PermanentSyncError(res.error || 'La devolución fue rechazada permanentemente.');
        }
        throw new Error(res.error || 'No se pudo completar la devolución');
      }

      const { data: persistedReturn, error: returnReadError } = await supabase
        .from('sales_returns')
        .select('id,status,sale_id')
        .eq('id', remoteReturnId)
        .maybeSingle();
      if (returnReadError) throw returnReadError;
      if (!persistedReturn || persistedReturn.status !== 'completed') {
        throw new Error('Supabase no confirmó la devolución como completada');
      }
      if (persistedReturn.sale_id) {
        const { data: saleRow, error: saleReadError } = await supabase
          .from('sales')
          .select('warehouse_id')
          .eq('id', persistedReturn.sale_id)
          .maybeSingle();
        if (saleReadError) throw saleReadError;
        if (saleRow?.warehouse_id) {
          // Igual que en la anulación: la devolución ya está confirmada, así que
          // el refresco de inventario es diagnóstico y no puede fallar el ítem.
          try {
            const inventoryRes = await pullBranchInventoryFromSupabase(saleRow.warehouse_id);
            if (inventoryRes.success) replaceWarehouseInventory(saleRow.warehouse_id, inventoryRes.inventory || []);
            else console.warn('[return_complete] Devolución confirmada; inventario se reconciliará después:', inventoryRes.message);
          } catch (inventoryError) {
            console.warn('[return_complete] Devolución confirmada; no se pudo reconciliar el inventario ahora:', inventoryError);
          }
        }
      }
      return true;
    }
    case 'receipt_config':
    case 'store_config': {
      // La tabla legacy public.settings ya no existe en el esquema actual.
      // Persistimos estos ajustes dentro del registro tenant-scoped de company_settings
      // para que la sincronización offline nunca quede reintentando contra una tabla inexistente.
      const { companyId } = await getActiveTenant();
      // camelCase, no snake_case: `writeCompanySettings` escribe `storeConfig` y
      // el pull lee `settings.storeConfig`. Con la clave snake_case el replay
      // offline guardaba la preferencia en un documento que nadie leía y el
      // cambio desaparecía al reconectar.
      const key = type === 'receipt_config' ? 'receiptConfig' : 'storeConfig';
      const { data: current, error: readError } = await supabase
        .from('company_settings')
        .select('settings')
        .eq('company_id', companyId)
        .maybeSingle();
      if (readError) throw readError;
      const currentSettings = (current?.settings && typeof current.settings === 'object') ? current.settings : {};
      const incomingConfig = (data && typeof data === 'object') ? data : {};
      const mergedSettings = { ...currentSettings, [key]: { ...(currentSettings as any)?.[key], ...incomingConfig } };
      const { error } = await supabase
        .from('company_settings')
        .upsert({ company_id: companyId, settings: mergedSettings, updated_at: new Date().toISOString() }, { onConflict: 'company_id' });
      if (error) throw error;
      return true;
    }
    default: throw new PermanentSyncError(`Tipo de operación offline no soportado: ${String(type)}`);
  }
}
