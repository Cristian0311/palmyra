import { Branch, Category, Product, InventoryLevel, CartItem, Transaction, ReturnItem, Currency, Customer, CashRegisterSession, User, PendingOrder, SalarySettlement, InventoryTransfer, Warranty, CashMovement, Supplier, SupplierOrder, InventoryAudit, FiscalConfig, DemandForecast, BankCard, BankTransaction } from '../../types';
import { generateId, generateReadableId } from '../../lib/utils';
import { 
  pullAllFromSupabase, pullPosBootstrapFromSupabase, pullBranchInventoryFromSupabase, pullBranchOperationalDataFromSupabase, pullGlobalCatalogDataFromSupabase, pullBankDataFromSupabase, pushProductToSupabase, 
  pushTransactionToSupabase, pushCashSessionToSupabase, pushWarrantyToSupabase, pushUserToSupabase, deleteUserFromSupabase, 
  SyncResult,
  pushBranchToSupabase, deleteBranchFromSupabase, pushCategoryToSupabase, deleteCategoryFromSupabase, deleteProductFromSupabase,
  pushCurrencyToSupabase, clearSupabaseData, pushBankCardToSupabase, updateBankCardMetadataToSupabase, setBankCardBalanceToSupabase, deleteBankCardFromSupabase, pushBankTransactionToSupabase, pushAllToSupabase,
  pushSupplierToSupabase, deleteSupplierFromSupabase, pushSupplierOrderToSupabase, pushCustomerToSupabase,
  applyInventoryAdjustmentToSupabase, reconcileInventoryToSupabase,
  pushReceiptConfigToSupabase, pushStoreConfigToSupabase, deleteTransactionFromSupabase, deleteCustomerFromSupabase, callReserveNCFRangeRPC, callTransferInventoryBulkRPC,
  deleteBankTransactionFromSupabase, clearSelectedDataFromSupabase, callOpenSessionRPCWithId, callProcessTransactionRPC, callVoidTransactionRPC, callCompleteReturnRPC, callTransferInventoryRPC, callReceiveSupplierOrderRPC, callStartInventoryAuditRPC, callSaveInventoryAuditCountRPC, callRequestInventoryAuditRecountRPC, callApproveInventoryAuditRPC, callCompleteInventoryAuditRPC, callCloseSessionRPC, pushCashSessionMetadataToSupabase, pushSalarySettlementToSupabase, hasPayrollEmployeeForSettlement, callCancelSessionRPC, callDeleteBankInternalTransferRPC, callDeleteBankTransactionRPC, callDeleteBankCardRPC, callProcessBankTransactionRPC
} from '../../services/supabaseSync';
import { getSupabaseCredentials } from '../../lib/supabase';
import { getActiveTenant } from '../../services/tenant';
import { loadCompensationSettings } from '../../services/team';
import { loadSaaSContext, signInSaaSAccount, signOutSaaSAccount } from '../../services/saas';
import { getOfflineQueue, enqueueOfflineItem, removeFromOfflineQueue, waitForOfflineQueueReady } from '../../services/offlineQueue';
import { normalizeSemanticText, areSemanticallyEqual } from '../../utils/textUtils';
import { getLocalDateYMD, normalizeBusinessDateYMD } from '../../utils/dateUtils';
import { getDeviceId } from '../../services/lanPresence';
import { localStateStorage, clearLocalStateStorage, flushLocalStateStorage } from '../../services/localStateStorage';
import { getPalmyraScopedStorageKey } from '../../services/localScope';
import { setCanonicalInventoryQuantity, validateTransferStock } from '../utils/inventoryTransforms';
import { buildLocalVoidTransactionPatch } from '../utils/localVoidTransaction';
import { buildLocalCompletedSalePatch } from '../utils/localCompletedSale';
import { replaceRemoteRecords } from '../utils/replaceRemoteRecords';
import { calculateExpectedCashBase, calculateExpectedBalances, buildDiscrepancyDetails } from '../../services/cash/expectedCash';
import { getCompletedTransactionsForSession } from '../../modules/reports/utils/reportSessionCalculations';
import { findSessionEmployeeUser } from '../../services/employeeCompensation';
import { removeFromOfflineQueueByAction, removeFromOfflineQueueByTransactionId } from '../../services/offlineQueue/outboxUtils';
import {
  getNcfDeviceId,
  loadNcfRanges,
  saveNcfRanges,
  invalidateNcfRange,
  withNcfLock,
  type LocalNcfRange,
} from '../../services/fiscal/ncfLocal';
import type { AppState } from '../storeTypes';
import { isCloudBusinessSyncAllowed } from '../../services/localPlanMode';


type StoreSet = (
  partial: Partial<AppState> | ((state: AppState) => Partial<AppState>)
) => void;
type StoreGet = () => AppState;

/**
 * Resuelve la fecha de negocio del arqueo/cierre como un día de calendario
 * (`YYYY-MM-DD`). Si la pantalla envía el valor del input se usa tal cual; si
 * no, se deriva del instante de cierre con el mismo criterio cubano de Reportes.
 */
function resolveSessionBusinessDate(explicit: string | undefined, closingDate: string): string {
  return normalizeBusinessDateYMD(explicit) || getLocalDateYMD(closingDate);
}

/**
 * Estampa la fecha de negocio elegida en las ventas del turno. `date` sigue
 * siendo el instante de creación (auditoría); Reportes agrupa por `businessDate`.
 */
function stampBusinessDateOnSales(
  transactions: Transaction[],
  targetIds: Set<string>,
  businessDate: string,
): Transaction[] {
  if (!businessDate || !targetIds.size) return transactions;
  return transactions.map(tx =>
    targetIds.has(String(tx.id)) && tx.businessDate !== businessDate
      ? { ...tx, businessDate }
      : tx
  );
}

/**
 * Las ventas del turno que todavía están en la cola durable deben viajar con la
 * misma fecha de negocio. `enqueueOfflineItem` fusiona el payload existente, así
 * que solo se añade `businessDate` sin perder la operación original.
 */
async function stampQueuedSalesBusinessDate(
  transactions: Transaction[],
  businessDate: string,
): Promise<void> {
  if (!businessDate || !transactions.length) return;
  const ids = new Set(transactions.map(tx => String(tx.id)));
  const queued = getOfflineQueue().filter(item =>
    item.type === 'transaction' && ids.has(String(item.data?.id || item.actionId))
  );
  for (const item of queued) {
    try {
      await enqueueOfflineItem('transaction', { businessDate }, item.actionId);
    } catch (error) {
      console.warn('[cashSession] No se pudo actualizar la fecha de negocio de una venta en cola:', error);
    }
  }
}

async function flushPendingCashOperationsForSession(sessionId: string): Promise<boolean> {
  const pending = getOfflineQueue()
    .filter(item =>
      (item.type === 'cash_movement' || item.type === 'cash_movement_delete') &&
      String(item.data?.sessionId || '') === String(sessionId)
    )
    .sort((a, b) => {
      const order = (type: string) => type === 'cash_movement' ? 0 : 1;
      return order(a.type) - order(b.type) ||
        a.timestamp.localeCompare(b.timestamp) ||
        a.id.localeCompare(b.id);
    });

  if (!pending.length) return true;

  const {
    pushCashMovementToSupabase,
    deleteCashMovementFromSupabase
  } = await import('../../services/supabaseSync');

  for (const item of pending) {
    const ok = item.type === 'cash_movement'
      ? await pushCashMovementToSupabase({
          id: String(item.data?.id || ''),
          sessionId: String(item.data?.sessionId || ''),
          type: item.data?.type === 'income' ? 'income' : 'expense',
          amount: Math.abs(Number(item.data?.amount) || 0),
          currencyCode: String(item.data?.currencyCode || 'CUP'),
          description: String(item.data?.description || '')
        })
      : await deleteCashMovementFromSupabase({
          id: String(item.data?.id || ''),
          sessionId: String(item.data?.sessionId || '')
        });

    if (!ok) return false;
    removeFromOfflineQueueByAction(item.type, item.actionId);
  }

  return true;
}

// Guard a nivel de módulo (no React state) para evitar aperturas duplicadas
// por race conditions entre re-renders, focus/online events, etc.
let _moduleLevelSessionOpeningGuard = false;

export function createCashActions(set: StoreSet, get: StoreGet): any {
  return {
  cashSessions: [],
  openSession: async (session) => {
    // Guard contra race conditions: si ya hay una apertura en curso, rechazar.
    if (_moduleLevelSessionOpeningGuard) {
      console.warn('[openSession] Ya hay una apertura de turno en curso; se rechaza la segunda llamada.');
      return false;
    }
    _moduleLevelSessionOpeningGuard = true;

    try {
    const existingSessions = get().cashSessions || [];

    // Ghost session prevention: si ya existe un turno abierto para este
    // usuario+ sucursal en la fecha de hoy, NO crear otro.
    const todayYMD = getLocalDateYMD(new Date().toISOString());
    const alreadyOpenForToday = existingSessions.find(s =>
      s.status === 'open' &&
      !s.deletedAt &&
      s.userId === session.userId &&
      s.branchId === session.branchId &&
      getLocalDateYMD(s.openedAt) === todayYMD
    );
    if (alreadyOpenForToday) {
      console.warn('[openSession] Ya existe un turno abierto para este usuario/sucursal/hoy; reutilizando.', alreadyOpenForToday.id);
      return true; // No crear duplicado; el caller debe detectar y usar el existente.
    }

    let maxTurn = 0;
    let maxDisplayTurn = 0;
    existingSessions.forEach(s => {
      const persisted = Number(s.turnNumber);
      if (Number.isFinite(persisted) && persisted > maxTurn) maxTurn = persisted;
      const displayNum = Number(s.displayTurnNumber);
      if (Number.isFinite(displayNum) && displayNum > maxDisplayTurn) maxDisplayTurn = displayNum;
    });

    // Contador local estable para la etiqueta «Turno-N» visible. Se asigna UNA
    // SOLA VEZ al abrir y NUNCA se reasigna, de modo que borrar otros turnos no
    // cambia las etiquetas de los turnos restantes.
    const nextDisplayTurn = Math.max(maxDisplayTurn, Number(get().lastDisplayTurnNumber) || 0) + 1;

    // Estampar deviceId para trazabilidad multi-dispositivo.
    const sessionWithDevice = { ...session, deviceId: session.deviceId || getDeviceId() };

    // Si hay red y el plan incluye respaldo, usar RPC para garantizar integridad y turno único
    if (navigator.onLine && isCloudBusinessSyncAllowed()) {
      try {
        const res = await callOpenSessionRPCWithId(sessionWithDevice);
        if (res.success && res.data) {
          const officialSession = {
            ...res.data,
            openingBalance: Number(res.data.opening_balance || res.data.opening_amount) || 0,
            openingAmount: Number(res.data.opening_amount || res.data.opening_balance) || 0,
            turnNumber: Number(res.data.turn_number) || undefined,
            displayTurnNumber: nextDisplayTurn,
            employeeId: sessionWithDevice.employeeId || res.data.employee_id || undefined,
            userId: sessionWithDevice.userId,
            branchId: sessionWithDevice.branchId,
            workerName: sessionWithDevice.workerName,
            workingEmployeeIds: sessionWithDevice.workingEmployeeIds?.length ? sessionWithDevice.workingEmployeeIds : [sessionWithDevice.userId],
            deviceId: sessionWithDevice.deviceId,
            movements: res.data.movements || []
          };
          set((state) => {
            // Deduplicar: si por alguna razón ya existe una sesión con el mismo ID, reemplazar.
            const sessions = (state.cashSessions || []).filter(s => s.id !== officialSession.id);
            return {
              cashSessions: [...sessions, officialSession],
              lastTurnNumber: Math.max(state.lastTurnNumber, Number(officialSession.turnNumber) || 0),
              lastDisplayTurnNumber: Math.max(Number(state.lastDisplayTurnNumber) || 0, nextDisplayTurn),
              cart: []
            };
          });
          return true;
        }
        if (res.errorCode) {
          console.warn("[openSession] Apertura rechazada por Supabase:", res.error);
          get().addNotification(res.error || 'No se pudo abrir el turno.', 'error');
          return false;
        }
      } catch (err) {
        console.warn("[openSession] Fallo de transporte al abrir; se conservará como operación offline:", err);
      }
    }

    const nextTurn = Math.max(maxTurn, get().lastTurnNumber || 0) + 1;
    // El turno creado offline necesita un ID estable y único que también pueda
    // usar la venta offline como session_id cuando llegue a Supabase.
    const sessionWithSequentialId = {
      ...sessionWithDevice,
      // Local optimistic label only. Supabase assigns the authoritative number
      // atomically on INSERT; the queue payload must never force a client number.
      turnNumber: nextTurn,
      // Etiqueta local estable: se asigna UNA SOLA VEZ y nunca cambia.
      displayTurnNumber: nextDisplayTurn,
      // Keep the original stable ID. If the online insert actually succeeded
      // but its response was lost, replaying this exact operation becomes an
      // idempotent lookup instead of creating a second turn.
      id: sessionWithDevice.id,
      workingEmployeeIds: sessionWithDevice.workingEmployeeIds && sessionWithDevice.workingEmployeeIds.length > 0
        ? sessionWithDevice.workingEmployeeIds
        : [sessionWithDevice.userId]
    };
    set((state) => {
      // Deduplicar: no añadir si ya existe una sesión con el mismo ID.
      const exists = (state.cashSessions || []).some(s => s.id === sessionWithSequentialId.id);
      if (exists) return {};
      return {
        cashSessions: [...(state.cashSessions || []), sessionWithSequentialId],
        lastTurnNumber: nextTurn,
        lastDisplayTurnNumber: Math.max(Number(state.lastDisplayTurnNumber) || 0, nextDisplayTurn),
        cart: [] // ASEGURAR QUE EL CARRITO ESTÉ VACÍO AL ABRIR NUEVO TURNO
      };
    });
    // Offline-first: never fire-and-forget a master write. The session must
    // survive a reload and be retried through the operation queue.
    await enqueueOfflineItem('cash_session', sessionWithSequentialId, `cash-open:${sessionWithSequentialId.id}`);
    await flushLocalStateStorage();
    return true;
    } finally {
      _moduleLevelSessionOpeningGuard = false;
    }
  },
  closeSession: async (sessionId, closingBalances, workerName, closingDate, discrepancyDeduction, sessionMeta, compensationOverride, businessDate) => {
    const finalClosingDate = closingDate || new Date().toISOString();
    const session = get().cashSessions.find(s => s.id === sessionId);
    if (!session) return false;
    // Fecha de negocio elegida por el cajero al cuadrar la caja. Es la que
    // Reportes usa para agrupar, filtrar y etiquetar la venta; el instante de
    // creación (`date`) queda solo como auditoría.
    const businessDateYMD = resolveSessionBusinessDate(businessDate, finalClosingDate);

    // Nunca cerrar remotamente mientras exista una venta/liquidación de este
    // turno todavía pendiente en la cola durable. En offline el cierre sí se
    // puede encolar, y el motor lo ordenará después de las ventas.
    const sessionOpenTime = new Date(session.openedAt).getTime();
    const closingTime = new Date(finalClosingDate).getTime();
    const pendingSessionTransactions = getOfflineQueue().filter(item => {
      if (item.type !== 'transaction') return false;
      const transaction = item.data || {};
      if (transaction.sessionId === sessionId) return true;
      if (transaction.sessionId) return false;
      const transactionTime = new Date(transaction.date).getTime();
      const transactionBranch = transaction.branchId || transaction.warehouseId;
      return transactionBranch === session.branchId &&
        Number.isFinite(transactionTime) &&
        transactionTime >= sessionOpenTime &&
        transactionTime <= closingTime;
    });
    if (pendingSessionTransactions.length > 0 && typeof navigator !== 'undefined' && navigator.onLine && isCloudBusinessSyncAllowed()) {
      get().addNotification(
        'No se puede cerrar todavía: hay ' + pendingSessionTransactions.length + ' venta(s) del turno pendientes de sincronizar.',
        'warning'
      );
      return false;
    }

    // Autoridad única de pertenencia (misma que Reportes): el cierre persiste el
    // esperado y las comisiones sobre los tickets que ese turno realmente tuvo.
    // Con el filtro propio, el arqueo contaba tickets heredados que Reportes
    // asignaba a otro turno y el número grabado cambiaba según la pantalla.
    const closingSession = { ...session, closedAt: finalClosingDate, status: 'closed' as const };
    const sessionTxs = getCompletedTransactionsForSession(
      closingSession,
      get().transactions,
      get().cashSessions
    );
    const user = findSessionEmployeeUser(session, get().users, workerName);
    // Todas las ventas del turno comparten el día de negocio del arqueo.
    const sessionSaleIds = new Set(sessionTxs.map(tx => String(tx.id)));
    await stampQueuedSalesBusinessDate(sessionTxs, businessDateYMD);

    let compensation = compensationOverride || null;
    if (!compensation && typeof navigator !== 'undefined' && navigator.onLine && isCloudBusinessSyncAllowed()) {
      try {
        const tenant = await getActiveTenant();
        if (tenant?.companyId) compensation = await loadCompensationSettings(tenant.companyId);
      } catch (error) {
        console.warn('[closeSession] No se pudo cargar la configuración global de compensación; se usará el fallback local:', error);
      }
    }
    const compensationMode = compensation?.mode === 'sales_percent' ? 'sales_percent' : 'fixed_product';
    const compensationRate = Math.max(0, Math.min(100, Number(compensation?.percentRate) || 0));

    const commissions = sessionTxs.reduce((sum, tx) => {
      const sellers = tx.sellerEmployeeIds?.length ? tx.sellerEmployeeIds : [tx.userId];
      const splitFactor = Math.max(1, sellers.length);
      return sum + sellers.reduce((sellerSum, sellerId) => {
        if (sellerId !== session.userId && sellerId !== session.employeeId && !(session.workingEmployeeIds || []).includes(sellerId)) return sellerSum;
        if (compensationMode === 'sales_percent') {
          return sellerSum + (Math.max(0, Number(tx.total) || 0) * compensationRate / 100) / splitFactor;
        }
        return sellerSum + (tx.items || []).reduce((itemSum, item) => {
          const productSnapshot = typeof item.product === 'string' ? undefined : item.product;
          const productId = typeof item.product === 'string' ? item.product : item.product?.id;
          const product = productId ? (get().products || []).find(p => p.id === productId) : undefined;
          const commissionValue = product?.commissionValue ?? productSnapshot?.commissionValue ?? (item as any).product_snapshot?.commissionValue ?? (item as any).commissionValue ?? 0;
          return itemSum + (Math.max(0, Number(commissionValue) || 0) * Math.max(0, Number(item.quantity) || 0)) / splitFactor;
        }, 0);
      }, 0);
    }, 0);
    const baseSalary = compensationMode === 'sales_percent' ? 0 : Math.max(0, Number(user?.baseSalary) || 0);
    const deduction = Math.max(0, Number(discrepancyDeduction) || 0);
    const settlement: SalarySettlement = {
      id: crypto.randomUUID(),
      userId: session.userId,
      userName: workerName || session.workerName || user?.name || 'Vendedor',
      sessionId,
      baseSalary,
      commissions,
      discrepancyDeduction: deduction,
      total: Math.max(0, (baseSalary + commissions) - deduction),
      date: finalClosingDate,
      status: 'pending'
    };
    const expectedCashBase = calculateExpectedCashBase({ ...session, closedAt: finalClosingDate }, sessionTxs, get().currencies || []);
    const updatedSession = {
      ...session,
      expectedBalance: expectedCashBase,
      closedAt: finalClosingDate,
      businessDate: businessDateYMD,
      status: 'closed' as 'closed',
      closingBalances: closingBalances || [],
      workerName: settlement.userName,
      closingDate: finalClosingDate,
      ...(sessionMeta || {})
    };
    const actionId = 'cash-close:' + sessionId;
    await enqueueOfflineItem('cash_session', { ...updatedSession, __operation: 'close', settlement }, actionId);

    if (navigator.onLine && isCloudBusinessSyncAllowed()) {
      try {
        const cashOperationsFlushed = await flushPendingCashOperationsForSession(sessionId);
        if (!cashOperationsFlushed) {
          throw new Error('No se pudieron confirmar todos los ingresos/egresos del turno antes del cierre.');
        }
        const res = await callCloseSessionRPC(sessionId, closingBalances || [], finalClosingDate, session.notes || '', settlement, expectedCashBase);
        if (!res.success) {
          // Los rechazos de negocio deben permanecer como rechazo; los errores
          // de transporte se manejan en el catch para dejar el cierre localmente
          // protegido y pendiente de sincronización.
          const rejection = String(res.error || '').toLowerCase();
          if (res.errorCode && (
            rejection.includes('permission_denied') ||
            rejection.includes('company_access_denied') ||
            rejection.includes('location_access_denied') ||
            rejection.includes('cash_session_not_found') ||
            rejection.includes('cash_session_not_open')
          )) {
            removeFromOfflineQueueByAction('cash_session', actionId);
            get().addNotification(String(res.error || 'No se pudo cerrar el turno'), 'error');
            return false;
          }
          if (res.errorCode) {
            // Rechazo del servidor sin mensaje conocido: no dejar el botón mudo.
            get().addNotification(String(res.error || 'No se pudo cerrar el turno'), 'error');
            return false;
          }
          throw new Error(res.error || 'No se pudo cerrar el turno');
        }
        const metadataOk = await pushCashSessionMetadataToSupabase(updatedSession);
        if (!metadataOk) throw new Error('El cierre fue confirmado, pero los datos del turno aún no pudieron sincronizarse.');
        const shouldPersistSalary = await hasPayrollEmployeeForSettlement(settlement);
        if (shouldPersistSalary) {
          const salaryOk = await pushSalarySettlementToSupabase(settlement, { employeeEligibilityChecked: true });
          if (!salaryOk) throw new Error('El cierre fue confirmado, pero la liquidación salarial aún no pudo sincronizarse.');
        } else {
          // Remove any stale payroll operation left by a previous failed sync.
          removeFromOfflineQueueByAction('salary_settlement', settlement.id);
        }
        set((state) => ({
          cashSessions: (state.cashSessions || []).map(s => s.id === sessionId ? updatedSession : s),
          transactions: stampBusinessDateOnSales(state.transactions || [], sessionSaleIds, businessDateYMD),
          salarySettlements: [
            ...(state.salarySettlements || []).filter(st => st.sessionId !== sessionId),
            ...(shouldPersistSalary ? [{ ...settlement, id: res.data?.settlement_id || settlement.id }] : [])
          ],
          cart: []
        }));
        removeFromOfflineQueueByAction('cash_session', actionId);
        return true;
      } catch (err) {
        console.warn("[closeSession] El cierre no pudo completarse en línea; se conserva localmente y queda durable para reintento:", err);
        set((state) => ({
          cashSessions: (state.cashSessions || []).map(s => s.id === sessionId ? updatedSession : s),
          transactions: stampBusinessDateOnSales(state.transactions || [], sessionSaleIds, businessDateYMD),
          salarySettlements: [...(state.salarySettlements || []).filter(st => st.sessionId !== sessionId), settlement],
          cart: []
        }));
        await flushLocalStateStorage();
        get().addNotification(
          'Caja cerrada localmente. El cierre quedó pendiente de sincronización.',
          'info'
        );
        return true;
      }
    }

    set((state) => ({
      cashSessions: (state.cashSessions || []).map(s => s.id === sessionId ? updatedSession : s),
      transactions: stampBusinessDateOnSales(state.transactions || [], sessionSaleIds, businessDateYMD),
      salarySettlements: [...(state.salarySettlements || []).filter(st => st.sessionId !== sessionId), settlement],
      cart: []
    }));
    await flushLocalStateStorage();
    return true;
  },
  updateCashSession: (id, updates) => {
    set((state) => ({
      cashSessions: (state.cashSessions || []).map(s =>
        s.id === id ? { ...s, ...updates } : s
      )
    }));
    const updated = get().cashSessions.find(s => s.id === id);
    if (!updated) return;

    // Los cambios administrativos (incluido el estado de auditoría) usan un
    // RPC de metadata. No hacemos UPDATE directo de cash_sessions porque el RLS
    // normal de POS puede bloquearlo aunque la modificación sea legítima.
    const actionId = `cash-snapshot:${id}`;
    void (async () => {
      try {
        await enqueueOfflineItem('cash_session', { ...updated, __operation: 'snapshot' }, actionId);
        await flushLocalStateStorage();

        if (!navigator.onLine || !isCloudBusinessSyncAllowed()) return;

        const synced = await pushCashSessionMetadataToSupabase(updated);
        if (!synced) return;

        removeFromOfflineQueueByAction('cash_session', actionId);
      } catch (error) {
        console.warn('[CashSession] La actualización quedó en cola para reintento:', error);
      }
    })();
  },
  joinOpenSession: (sessionId, userId, workerName) => {
    const session = get().cashSessions.find(s => s.id === sessionId);
    if (!session || session.status !== 'open') return;
    const employeeIds = [...(session.workingEmployeeIds || [])];
    if (userId && !employeeIds.includes(userId)) employeeIds.push(userId);
    const updatedSession: CashRegisterSession = {
      ...session,
      workingEmployeeIds: employeeIds,
      workerName: workerName || session.workerName
    };
    set((state) => ({
      cashSessions: (state.cashSessions || []).map(s => s.id === sessionId ? updatedSession : s)
    }));
    // Joining a shared shift is a real state change and must survive reloads.
    const actionId = `cash-join:${sessionId}:${userId}`;
    void enqueueOfflineItem('cash_session', updatedSession, actionId).then(async () => {
      if (!navigator.onLine || !isCloudBusinessSyncAllowed()) return;
      const synced = await pushCashSessionToSupabase(updatedSession);
      if (synced) {
        removeFromOfflineQueueByAction('cash_session', actionId);
      } else {
        console.warn('[joinOpenSession] La unión no fue confirmada; permanece durable para replay.');
      }
    }).catch(err => console.warn('[joinOpenSession] No se pudo persistir la intención de unión:', err));
  },
  getCurrentSession: (branchId, userId) => {
    const sessions = get().cashSessions || [];
    if (!userId) return undefined;
    
    // Strict match: must be open AND not deleted AND the specific user must be the opener or in working employees
    // Strictly isolate by branchId so cross-tablet/cross-branch sessions never collide
    return sessions.find(s => 
      s.status === 'open' && 
      !s.deletedAt &&
      (s.userId === userId || s.workingEmployeeIds?.includes(userId)) &&
      (branchId ? s.branchId === branchId : true)
    );
  },

  addInformationalSoldProductToSession: async (sessionId, itemData, affectStock, isDeduction = false) => {
    const session = get().cashSessions.find(s => s.id === sessionId);
    if (!session) {
      return { success: false };
    }

    const txs = get().transactions || [];
    const maxNum = txs.reduce((max, t) => {
      const match = t.id?.match(/INF-(\d+)/i) || t.id?.match(/ADJ-(\d+)/i) || t.id?.match(/SUB-(\d+)/i);
      return match ? Math.max(max, parseInt(match[1], 10)) : max;
    }, 0);
    const nextNum = Math.max(txs.length, maxNum) + 1;
    const prefix = isDeduction ? 'SUB' : 'INF';
    // These informational records can also originate from multiple terminals.
    const txId = `${prefix}-${nextNum.toString().padStart(3, '0')}-${crypto.randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`;

    const rawTotalAmount = itemData.quantity * itemData.price;
    const totalAmount = isDeduction ? -Math.abs(rawTotalAmount) : Math.abs(rawTotalAmount);
    const itemQty = isDeduction ? -Math.abs(itemData.quantity) : Math.abs(itemData.quantity);

    const txDate = session.closingDate || session.closedAt || session.openedAt || new Date().toISOString();
    const currencyCode = itemData.currencyCode || get().getBaseCurrency().code;
    const curr = get().currencies.find(c => c.code === currencyCode);
    const rate = curr?.rateToBase || 1;

    const informationalTx: Transaction = {
      id: txId,
      branchId: session.branchId,
      userId: itemData.userId || session.userId,
      cashierName: itemData.workerName || session.workerName,
      date: txDate,
      subtotal: totalAmount,
      tax: 0,
      total: totalAmount,
      items: [
        {
          id: crypto.randomUUID(),
          product: {
            id: itemData.productId,
            name: itemData.productName,
            price: itemData.price,
            costPrice: 0,
            sku: isDeduction ? 'SUB' : 'INF'
          } as any,
          quantity: itemQty,
          price: itemData.price,
          total: totalAmount
        }
      ],
      payments: [
        {
          method: itemData.paymentMethod || 'cash',
          amount: totalAmount,
          currencyCode: currencyCode as any,
          exchangeRate: rate
        }
      ],
      status: 'completed',
      sessionId: session.id,
      notes: isDeduction
        ? (affectStock ? 'AJUSTE_AUDITORIA_RESTAR_DUPLICADO (Sumando stock devuelto a almacén)' : 'AJUSTE_AUDITORIA_RESTAR_DUPLICADO (Sin afectar stock)')
        : (affectStock ? 'AJUSTE_MANUAL_INFORME (Afectando stock físico)' : 'AJUSTE_MANUAL_INFORME (Sin afectar stock físico)')
    };

    // Agregar a transacciones locales
    set(state => ({
      transactions: [informationalTx, ...state.transactions]
    }));

    // Acción sobre el inventario físico del almacén de la sucursal:
    // Si isDeduction = false (agregar faltante): descontamos de inventario (-quantity)
    // Si isDeduction = true (restar producto anotado doble): SUMAMOS nuevamente al inventario de almacén (+quantity)
    if (affectStock) {
      const stockDelta = isDeduction ? Math.abs(itemData.quantity) : -Math.abs(itemData.quantity);
      get().adjustInventory(itemData.productId, session.branchId, stockDelta, itemData.variantLabel);
    }

    // Sincronizar transacción con Supabase
    pushTransactionToSupabase(informationalTx).catch(() => {});

    // Los registros AJUSTE_* son movimientos informativos de inventario.
    // Nunca deben modificar una liquidación salarial ya cerrada.

    return { success: true, transactionId: txId };
  },

  subtractInformationalProductFromSession: async (sessionId, itemData, affectStock = true) => {
    return get().addInformationalSoldProductToSession(sessionId, itemData, affectStock, true);
  },

  forceCloseSessionFromReports: async (sessionId, closingBalances, closingDate, notes, businessDate) => {
    const session = get().cashSessions.find(s => s.id === sessionId);
    if (!session) return { success: false };

    const finalClosingDate = closingDate || new Date().toISOString();
    // Mismo bloqueo que `closeSession`: cerrar en línea con ventas del turno
    // todavía en la cola hacía que su replay recibiera `invalid_cash_session`
    // y quedara rechazada, mientras la liquidación salarial ya estaba guardada.
    const sessionOpenTime = new Date(session.openedAt).getTime();
    const closingTime = new Date(finalClosingDate).getTime();
    const pendingSessionTransactions = getOfflineQueue().filter(item => {
      if (item.type !== 'transaction') return false;
      const transaction = item.data || {};
      if (transaction.sessionId === sessionId) return true;
      if (transaction.sessionId) return false;
      const transactionTime = new Date(transaction.date).getTime();
      const transactionBranch = transaction.branchId || transaction.warehouseId;
      return transactionBranch === session.branchId &&
        Number.isFinite(transactionTime) &&
        transactionTime >= sessionOpenTime &&
        transactionTime <= closingTime;
    });
    if (pendingSessionTransactions.length > 0 && typeof navigator !== 'undefined' && navigator.onLine && isCloudBusinessSyncAllowed()) {
      get().addNotification(
        'No se puede cerrar todavía: hay ' + pendingSessionTransactions.length + ' venta(s) del turno pendientes de sincronizar.',
        'warning'
      );
      return { success: false };
    }
    const businessDateYMD = resolveSessionBusinessDate(businessDate, finalClosingDate);
    const finalBalances = closingBalances && closingBalances.length > 0
      ? closingBalances
      : session.closingBalances && session.closingBalances.length > 0
        ? session.closingBalances
        : [{ currencyCode: get().getBaseCurrency().code, amount: session.openingBalance || 0, method: 'cash' as const, exchangeRate: 1 }];

    // Misma autoridad que el cierre normal y que Reportes. Aquí además el filtro
    // pedía `t.sessionId == null`, así que un ticket heredado con `session_id`
    // vacío (las migraciones escriben '') no entraba al arqueo forzado aunque el
    // turno fuera su dueño.
    const sessionTxs = getCompletedTransactionsForSession(
      { ...session, closedAt: finalClosingDate, status: 'closed' as const },
      get().transactions || [],
      get().cashSessions
    );
    const user = findSessionEmployeeUser(session, get().users);
    const sessionSaleIds = new Set(sessionTxs.map(tx => String(tx.id)));
    await stampQueuedSalesBusinessDate(sessionTxs, businessDateYMD);
    let compensation = null;
    if (navigator.onLine && isCloudBusinessSyncAllowed()) {
      try {
        const tenant = await getActiveTenant();
        if (tenant?.companyId) compensation = await loadCompensationSettings(tenant.companyId);
      } catch (error) {
        console.warn('[forceCloseSessionFromReports] No se pudo cargar la compensación global; se usará el fallback local:', error);
      }
    }
    const compensationMode = compensation?.mode === 'sales_percent' ? 'sales_percent' : 'fixed_product';
    const compensationRate = Math.max(0, Math.min(100, Number(compensation?.percentRate) || 0));
    const commissions = sessionTxs.reduce((sum, tx) => {
      const sellers = tx.sellerEmployeeIds?.length ? tx.sellerEmployeeIds : [tx.userId];
      const splitFactor = Math.max(1, sellers.length);
      return sum + sellers.reduce((sellerSum, sellerId) => {
        if (sellerId !== session.userId && sellerId !== session.employeeId && !(session.workingEmployeeIds || []).includes(sellerId)) return sellerSum;
        if (compensationMode === 'sales_percent') {
          return sellerSum + (Math.max(0, Number(tx.total) || 0) * compensationRate / 100) / splitFactor;
        }
        return sellerSum + (tx.items || []).reduce((itemSum, item) => {
          const productSnapshot = typeof item.product === 'string' ? undefined : item.product;
          const productId = typeof item.product === 'string' ? item.product : item.product?.id;
          const product = productId ? (get().products || []).find(p => p.id === productId) : undefined;
          const commissionValue = product?.commissionValue ?? productSnapshot?.commissionValue ?? (item as any).product_snapshot?.commissionValue ?? (item as any).commissionValue ?? 0;
          return itemSum + (Math.max(0, Number(commissionValue) || 0) * Math.max(0, Number(item.quantity) || 0)) / splitFactor;
        }, 0);
      }, 0);
    }, 0);
    const baseSalary = compensationMode === 'sales_percent' ? 0 : Math.max(0, Number(user?.baseSalary) || 0);
    const settlement: SalarySettlement = {
      id: crypto.randomUUID(),
      userId: session.userId,
      userName: session.workerName || user?.name || 'Vendedor',
      sessionId: session.id,
      baseSalary,
      commissions,
      discrepancyDeduction: 0,
      total: baseSalary + commissions,
      date: finalClosingDate,
      status: 'pending'
    };
    // El esperado se calcula con la ventana del cierre (closedAt) para que lo
    // grabado sea el esperado del cierre, no el de "ahora".
    const expectedCashBase = calculateExpectedCashBase({ ...session, closedAt: finalClosingDate }, sessionTxs, get().currencies || []);
    const baseCurrency = get().getBaseCurrency();
    const expectedBalances = calculateExpectedBalances(
      { ...session, closedAt: finalClosingDate },
      sessionTxs,
      baseCurrency,
    );
    // Misma función de descuadre que usa Reportes: toda diferencia real cuenta
    // y las diferencias se redondean igual que el esperado.
    const discrepancyDetails = buildDiscrepancyDetails(expectedBalances, finalBalances);
    const updatedSession: CashRegisterSession = {
      ...session,
      expectedBalance: expectedCashBase,
      status: 'closed',
      closedAt: finalClosingDate,
      businessDate: businessDateYMD,
      closingDate: finalClosingDate,
      closingBalances: finalBalances,
      ...(discrepancyDetails.length > 0
        ? { hasDiscrepancy: true, discrepancyDetails, auditStatus: 'pending_review' as const }
        : { hasDiscrepancy: false }),
      notes: notes ? (session.notes ? session.notes + ' | ' + notes : notes) : session.notes
    };
    const queueData = { ...updatedSession, __operation: 'close', settlement };
    await enqueueOfflineItem('cash_session', queueData, 'cash-close:' + sessionId);

    if (navigator.onLine && isCloudBusinessSyncAllowed()) {
      try {
        const cashOperationsFlushed = await flushPendingCashOperationsForSession(sessionId);
        if (!cashOperationsFlushed) {
          throw new Error('No se pudieron confirmar todos los ingresos/egresos del turno antes del cierre.');
        }
        const res = await callCloseSessionRPC(sessionId, finalBalances, finalClosingDate, updatedSession.notes || '', settlement, expectedCashBase);
        if (!res.success) {
          // El cierre nunca debe quedar a medias: si el servidor rechaza o falla,
          // caemos al cierre local protegido para sincronización posterior.
          throw new Error(res.error || 'No se pudo cerrar el turno en el servidor.');
        }
        const metadataOk = await pushCashSessionMetadataToSupabase(updatedSession);
        if (!metadataOk) throw new Error('El cierre fue confirmado, pero los datos del turno aún no pudieron sincronizarse.');
        const shouldPersistSalary = await hasPayrollEmployeeForSettlement(settlement);
        if (shouldPersistSalary) {
          const salaryOk = await pushSalarySettlementToSupabase(settlement, { employeeEligibilityChecked: true });
          if (!salaryOk) throw new Error('El cierre fue confirmado, pero la liquidación salarial aún no pudo sincronizarse.');
        } else {
          removeFromOfflineQueueByAction('salary_settlement', settlement.id);
        }
        set(state => ({
          cashSessions: state.cashSessions.map(s => s.id === sessionId ? updatedSession : s),
          transactions: stampBusinessDateOnSales(state.transactions || [], sessionSaleIds, businessDateYMD),
          salarySettlements: [
            ...(state.salarySettlements || []).filter(st => st.sessionId !== sessionId),
            ...(shouldPersistSalary ? [{ ...settlement, id: res.data?.settlement_id || settlement.id }] : [])
          ]
        }));
        removeFromOfflineQueueByAction('cash_session', 'cash-close:' + sessionId);
        return { success: true };
      } catch (err) {
        set(state => ({
          cashSessions: state.cashSessions.map(s => s.id === sessionId ? updatedSession : s),
          transactions: stampBusinessDateOnSales(state.transactions || [], sessionSaleIds, businessDateYMD),
          salarySettlements: [...(state.salarySettlements || []).filter(st => st.sessionId !== sessionId), settlement]
        }));
        await flushLocalStateStorage();
        get().addNotification('Cierre realizado localmente. Quedó protegido para sincronización.', 'info');
        return { success: true, pending: true };
      }
    }

    set(state => ({
      cashSessions: state.cashSessions.map(s => s.id === sessionId ? updatedSession : s),
      transactions: stampBusinessDateOnSales(state.transactions || [], sessionSaleIds, businessDateYMD),
      salarySettlements: [...(state.salarySettlements || []).filter(st => st.sessionId !== sessionId), settlement]
    }));
    // Sin conexión o plan Gratis: el cierre ya quedó encolado ('cash-close:…'),
    // pero el snapshot local debe persistirse como en el camino con error online.
    await flushLocalStateStorage();
    return { success: true };
  },
  };
}
