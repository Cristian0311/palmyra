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
  deleteBankTransactionFromSupabase, clearSelectedDataFromSupabase, callOpenSessionRPCWithId, callProcessTransactionRPC, callVoidTransactionRPC, callCompleteReturnRPC, callTransferInventoryRPC, callReceiveSupplierOrderRPC, callStartInventoryAuditRPC, callSaveInventoryAuditCountRPC, callRequestInventoryAuditRecountRPC, callApproveInventoryAuditRPC, callCompleteInventoryAuditRPC, callCloseSessionRPC, callCancelSessionRPC, callDeleteBankInternalTransferRPC, callDeleteBankTransactionRPC, callDeleteBankCardRPC, callProcessBankTransactionRPC
} from '../../services/supabaseSync';
import { getSupabaseCredentials } from '../../lib/supabase';
import { loadSaaSContext, signInSaaSAccount, signOutSaaSAccount } from '../../services/saas';
import { getOfflineQueue, enqueueOfflineItem, removeFromOfflineQueue, waitForOfflineQueueReady, isOfflineQueueHydrated } from '../../services/offlineQueue';
import { areSemanticallyEqual } from '../../utils/textUtils';
import { localStateStorage, clearLocalStateStorage, flushLocalStateStorage, readLocalStateStorage } from '../../services/localStateStorage';
import { getPalmyraScopedStorageKey, getPalmyraLocalScope } from '../../services/localScope';
import { setCanonicalInventoryQuantity, validateTransferStock } from '../utils/inventoryTransforms';
import { buildLocalVoidTransactionPatch } from '../utils/localVoidTransaction';
import { buildLocalCompletedSalePatch } from '../utils/localCompletedSale';
import { replaceRemoteRecords, keepLocalTransactionFields } from '../utils/replaceRemoteRecords';
import { archivedProductIdSet, isArchivedProduct, removeArchivedProducts } from '../../utils/catalogVisibility';
import { calculateExpectedCashBase } from '../../services/cash/expectedCash';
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
import { buildSupabaseSyncState } from '../utils/buildSupabaseSyncState';
import { mergeById, mergeUnique, applySessionBusinessDate } from '../utils/syncMerges';
import {
  collectPendingCashSessionIds,
  collectPendingInventoryKeys,
  collectPendingTransactionIds,
  mergeBranchInventory,
  mergeBranchOperationalData
} from '../utils/offlineProtection';
import { readSyncLedger, recordSyncMoment } from '../../services/offline/syncLedger';
import { dedupeTransferRows, filterLocalTransfers, mergeTransferLists, transferIdentityKey } from '../../services/localDb/repositories';
import { applyTransferStatusOverrides } from '../../services/cloudSync/transferHistory';
import {
  loadBootstrapData,
  pullSalesHistoryPage,
  HISTORY_PAGE_DEFAULT_LIMIT,
  type BootstrapReport,
} from '../../services/supabaseSync';
import { archiveOldTransactions, getArchivedTransactionCount } from '../../services/transactionArchive';
import { useStore } from '../useStore';


type StoreSet = (
  partial: Partial<AppState> | ((state: AppState) => Partial<AppState>)
) => void;
type StoreGet = () => AppState;

/** Ventana de gracia: repetir el arranque en este plazo no gasta red. */
export const BOOTSTRAP_COOLDOWN_MS = 10 * 60 * 1000;

let bootstrapInFlight: Promise<boolean> | null = null;
/** Sincronización completa en vuelo: dos llamadas no deben aplicar snapshots cruzados. */
let syncInFlight: Promise<SyncResult> | null = null;
let historyCursor: string | null = null;
/** Componente `id` del cursor de historial: keyset por tupla (fecha, id). */
let historyCursorId: string | null = null;
let historyExhausted = false;

/** Éxito del arranque POR EMPRESA: una empresa nunca valida la caché de otra. */
const bootstrapSuccessByCompany = new Map<string, number>();
/** Última empresa con la que se ejecutó el arranque (para detectar cambio de tenant). */
let bootstrapCompanyId = '';
/** Autocuración: como mucho una descarga completa por empresa y sesión. */
const selfHealDoneFor = new Set<string>();

export type BootstrapActionOptions = {
  force?: boolean;
  /** Inyección para pruebas: cliente y empresa sin red. */
  supabase?: any;
  tenant?: { companyId: string };
  now?: Date | string;
  /** Inyección para pruebas: estado de conexión. */
  isOnline?: () => boolean;
  /** Inyección para pruebas: snapshot persistido (JSON de zustand). */
  localSnapshot?: string | null;
  /** Inyección para pruebas: descarga completa de autocuración. */
  fullPull?: (companyId: string) => Promise<unknown>;
  /** Inyección para pruebas: historial de traslados de la autocuración. */
  transferHistoryPull?: (companyId: string) => Promise<{
    success: boolean;
    transfers: InventoryTransfer[];
  }>;
};

function isOnlineNow(options?: BootstrapActionOptions): boolean {
  try {
    if (options?.isOnline) return options.isOnline() !== false;
    return !(typeof navigator !== 'undefined' && navigator.onLine === false);
  } catch {
    return false;
  }
}

function lastPullMomentMs(companyId?: string): number {
  const ledger = readSyncLedger().lastPullAt;
  const parsed = ledger ? Date.parse(ledger) : NaN;
  const companyMoment = companyId ? bootstrapSuccessByCompany.get(companyId) || 0 : 0;
  return Math.max(companyMoment, Number.isFinite(parsed) ? parsed : 0);
}

function oldestTransactionIso(transactions: Transaction[]): string | null {
  let oldest: string | null = null;
  for (const tx of transactions || []) {
    const date = (tx as any)?.date;
    if (typeof date !== 'string' || !date) continue;
    if (!oldest || date < oldest) oldest = date;
  }
  return oldest;
}

function pendingIds(queue: { type: string; data?: any; actionId?: string }[], types: string[]): Set<string> {
  return new Set(
    queue
      .filter(i => types.includes(i.type))
      .map(i => String(i.data?.id ?? i.data?.operationId ?? i.actionId ?? ''))
      .filter(Boolean)
  );
}

/** ¿La sección remota llegó completa? Sin informe se asume que sí. */
export function sectionLoaded(report: BootstrapReport | undefined, key: string): boolean {
  if (!report?.sections) return true;
  const entry = report.sections[key];
  return !entry || entry.ok !== false;
}

function referencedBranchIds(state: AppState): Set<string> {
  const ids = new Set<string>();
  if (state.currentBranchId) ids.add(String(state.currentBranchId));
  for (const item of state.inventory || []) if (item?.branchId) ids.add(String(item.branchId));
  for (const tx of state.transactions || []) if ((tx as any)?.branchId) ids.add(String((tx as any).branchId));
  for (const session of state.cashSessions || []) if ((session as any)?.branchId) ids.add(String((session as any).branchId));
  for (const transfer of state.transfers || []) {
    if ((transfer as any)?.fromBranchId) ids.add(String((transfer as any).fromBranchId));
    if ((transfer as any)?.toBranchId) ids.add(String((transfer as any).toBranchId));
  }
  return ids;
}

/**
 * Fusiona el arranque acotado con el estado local sin purgar historial:
 * lo que no entró en la ventana sigue disponible desde la caché del equipo.
 *
 * Con `report`, cada sección se reemplaza SOLO si su consulta remota terminó
 * bien. Una sección caída (red, RLS, presupuesto) conserva la caché local y
 * nunca se sobrescribe con `[]`.
 */
export function mergeBootstrapSnapshot(d: any, state: AppState, report?: BootstrapReport): Partial<AppState> {
  const queue = getOfflineQueue();
  const pendingTransactions = collectPendingTransactionIds(queue);
  const pendingSessions = collectPendingCashSessionIds(queue);
  const pendingInventoryKeys = collectPendingInventoryKeys(queue, {
    transactions: state.transactions || [],
    returns: state.returns || [],
    supplierOrders: state.supplierOrders || []
  });
  const loaded = (key: string) => sectionLoaded(report, key);

  // Lápidas de anulación (1.3.31): VENTAS anuladas en la nube. La descarga
  // normal excluye `status='voided'`, así que sin esta lista una venta anulada
  // en otro dispositivo quedaba viva para siempre en este equipo. Los TURNOS
  // anulados ya no se purgan: se descargan como filas reales (estado + fechas)
  // para que sus tickets mantengan el turno verdadero y Reportes deje de
  // sintetizar un turno fantasma distinto en cada refresco.
  const tombstones = (d.voidedTombstones && d.voidedTombstones.ok === true) ? d.voidedTombstones : null;
  const voidedSaleKeys = new Set<string>([
    ...((tombstones?.saleIds || []) as string[]).map(String),
    ...((tombstones?.ticketIds || []) as string[]).map(String),
  ]);
  // La cola durable ya está cargada: un flag `offlinePending` sin item en cola
  // es reliquia de una venta ya reenviada (useStore solo lo activa, nunca lo
  // borra al recargar) y deja de blindar la copia local contra la nube.
  const queueHydrated = isOfflineQueueHydrated();

  const mergedCashSessions = (() => {
    if (!loaded('cashSessions')) return state.cashSessions || [];
    const map = new Map<string, CashRegisterSession>();
    for (const session of state.cashSessions || []) map.set(String(session.id), session);
    for (const session of d.cashSessions || []) {
      const key = String(session.id);
      const local: any = map.get(key);
      const localVoided = local && (local.status === 'voided' || local.status === 'cancelled');
      const remoteVoided = session.status === 'voided' || (session as any).status === 'cancelled';
      // Un cierre local nunca se reabre por un snapshot retrasado, y un turno
      // anulado en este equipo no se "revive" porque la nube aún lo muestre
      // cerrado (la anulación pudo no haber llegado todavía).
      if (local && (
        pendingSessions.has(key) ||
        (local.status === 'closed' && session.status === 'open') ||
        (localVoided && !remoteVoided)
      )) continue;
      map.set(key, session);
    }
    return Array.from(map.values());
  })();

  const mergedTransactions = (() => {
    if (!loaded('sales')) return state.transactions || [];
    const map = new Map<string, Transaction>();
    for (const tx of state.transactions || []) map.set(String(tx.id), tx);

    // Doble identidad (1.3.30/1.3.31): la descarga clavea por
    // `metadata.ticket_id || sales.id`. Si el RPC que escribe el ticket_id
    // falló en silencio, la copia local (id legible, remoteId uuid) y la copia
    // remota (id uuid) conviven: el ticket aparece dos veces o con las líneas
    // recortadas en uno de los dos. Se resuelven ambos alias al colocar la
    // fila descargada.
    const localKeyByRemoteId = new Map<string, string>();
    for (const [key, tx] of map) {
      const rid = (tx as any)?.remoteId ? String((tx as any).remoteId) : '';
      if (rid) localKeyByRemoteId.set(rid, key);
    }
    const isPendingTx = (tx: any): boolean => {
      if (!tx) return false;
      const key = String(tx.id ?? '');
      const rid = tx.remoteId ? String(tx.remoteId) : '';
      return pendingTransactions.has(key) || (!!rid && pendingTransactions.has(rid));
    };

    for (const tx of d.transactions || []) {
      const key = String(tx.id);
      const remoteId = (tx as any).remoteId ? String((tx as any).remoteId) : '';

      const aliasKey = remoteId && remoteId !== key ? localKeyByRemoteId.get(remoteId) : undefined;
      const local: any = map.get(key) ?? (aliasKey ? map.get(aliasKey) : undefined);
      if (isPendingTx(tx) || isPendingTx(local)) continue;
      // El anulado local manda sobre la copia viva descargada: una reescritura
      // tardía del reenvío no debe resucitar el ticket en este equipo.
      if (local?.deletedAt) continue;
      // Ventas sin reenviar de verdad (aún en cola o cola sin hidratar) no se
      // pisan; con la cola cargada, el flag huérfano cede ante la nube.
      if (local && local.offlinePending === true && !queueHydrated) continue;

      let incoming: any = keepLocalTransactionFields(tx as any, local as any) ?? tx;
      // La fecha de negocio del turno se propaga a la venta (el cloud solo la
      // guarda en el turno cuando el arqueo fue retroactivo): sin esto, cada
      // arranque devolvía los tickets atrasados a su día de captura y el
      // reporte los mostraba "saltando" de turno/día.
      if (incoming && !incoming.businessDate && incoming.sessionId) {
        const session = (d.cashSessions || []).find((s: any) => String(s.id) === String(incoming.sessionId));
        if (session?.businessDate) incoming = { ...incoming, businessDate: session.businessDate };
      }
      // Identidad de turno: un ticket ya estancado localmente NO se suelta
      // porque la descarga no traiga `cash_session_id` (el RPC no lo persistió
      // o la ventana llegó parcial). Soltarlo lo entregaba a la imputación por
      // ventana y lo hacía cambiar de turno —y de productos visibles— entre
      // refrescos, que es exactamente el reclamo del dueño.
      if (incoming && !incoming.sessionId && local?.sessionId) {
        incoming = { ...incoming, sessionId: local.sessionId };
      }
      if (aliasKey && aliasKey !== key) map.delete(aliasKey);
      map.set(key, incoming);
    }

    // Lápidas: tickets anulados en la nube. Se MARCAN con `deletedAt` (misma
    // convención que localVoidTransaction) en vez de borrarse: Reportes ya los
    // filtra, el almacén conserva la auditoría y una recuperación posterior
    // (levantar la anulación en la nube) reconverge sin datos inventados.
    if (voidedSaleKeys.size) {
      for (const [key, tx] of Array.from(map.entries())) {
        const row = tx as any;
        if (row.deletedAt) continue;
        if (isPendingTx(row) || pendingSessions.has(String(row.sessionId || ''))) continue;
        if (row.offlinePending === true && !queueHydrated) continue;
        const rid = row.remoteId ? String(row.remoteId) : '';
        if (voidedSaleKeys.has(key) || (!!rid && voidedSaleKeys.has(rid))) {
          map.set(key, { ...row, deletedAt: new Date().toISOString(), deleteReason: 'Anulada en la nube' } as Transaction);
        }
      }
    }

    // Purga por ausencia ELIMINADA (1.3.35): antes se borraban ventas locales
    // con `remoteId` cuya venta no venía en la descarga de la ventana
    // (90 días / 300 filas) cuando `salesWindowComplete` era true. Esa
    // "ausencia" nunca demuestra un borrado: la descarga excluye `status`
    // NULL y anulados, pagina por offset sin desempate y puede ir por detrás
    // del materializador (una venta recién confirmada tarda en aparecer en
    // `sales`). Resultado: al abrir Reportes se borraban ventas reales del
    // equipo y solo sobrevivía la nómina (los `salarySettlements` no se
    // podan). Los borrados legítimos llegan como lápidas (`voidedSaleKeys`)
    // y se marcan con `deletedAt` arriba; la ausencia ya no borra nada.

    return applySessionBusinessDate(Array.from(map.values()), mergedCashSessions);
  })();

  const mergedTransfers = (() => {
    if (!loaded('transfers')) return state.transfers || [];
    // Las filas remotas llegan UNA POR LÍNEA (id = id de línea, operationId =
    // uuid del traslado) mientras que las locales offline usan id = uuid.
    // Comparar id||operationId mezcla ambos espacios y deja convivir un
    // despacho local pendiente con su copia remota. La identidad de un
    // traslado es operationId || id: la fila local se conserva SOLO si la
    // nube no trae esa operación, y las remotas se desduplican por id para
    // absorber solapes de paginación.
    const remoteRows = dedupeTransferRows(d.transfers || []);
    return applyTransferStatusOverrides(mergeTransferLists(remoteRows, state.transfers || []));
  })();

  const pendingBranchIds = pendingIds(queue, ['branch']);
  const pendingBranchDeleteIds = pendingIds(queue, ['branch_delete']);
  const pendingCategoryIds = pendingIds(queue, ['category']);
  const pendingCategoryDeleteIds = pendingIds(queue, ['category_delete']);
  const pendingProductIds = pendingIds(queue, ['product']);
  const pendingProductDeleteIds = pendingIds(queue, ['product_delete']);
  const pendingUserIds = pendingIds(queue, ['user']);
  const pendingUserDeleteIds = pendingIds(queue, ['user_delete']);
  const pendingCustomerIds = pendingIds(queue, ['customer_delete', 'customer']);
  const pendingCustomerDeleteIds = pendingIds(queue, ['customer_delete']);

  // Almacenes: se conservan los inactivos/archivados que ESTE equipo ya usa
  // (sucursal activa, inventario, ventas, turnos o traslados), para que una
  // bodega archivada en la nube no deje operaciones huérfanas.
  const branches = (() => {
    if (!loaded('warehouses')) return state.branches || [];
    const referenced = referencedBranchIds(state);
    const localIds = new Set((state.branches || []).map(b => b.id));
    const remoteRows = (d.branches || []).filter((b: any) =>
      b.isActive !== false || referenced.has(b.id) || localIds.has(b.id)
    );
    return replaceRemoteRecords(remoteRows, state.branches || [], pendingBranchIds)
      .filter(b => !pendingBranchDeleteIds.has(b.id));
  })();
  const validBranchIds = new Set(branches.map(b => b.id));
  const nextBranchId = state.currentBranchId && validBranchIds.has(state.currentBranchId)
    ? state.currentBranchId
    : (branches[0]?.id || state.currentBranchId);

  const users = (() => {
    if (!loaded('users')) return state.users || [];
    const merged = mergeById(d.users || [], state.users || [], pendingUserIds);
    const map = new Map(merged.map(u => [String(u.id), u]));
    for (const local of state.users || []) {
      if (pendingUserIds.has(String(local.id)) && !map.has(String(local.id))) map.set(String(local.id), local);
    }
    return Array.from(map.values()).filter(u => !pendingUserDeleteIds.has(String(u.id)));
  })();

  // Productos y categorías: un producto archivado en la nube (así se borra:
  // `palmyra_archive_product` deja `status='archived'` y la fila sigue llegando)
  // desaparece del catálogo de TODOS los equipos. Antes se rescataba cuando el
  // equipo lo tenía local o una venta vieja lo citaba, y por eso un borrado hecho
  // en un móvil reaparecía en el inventario de los demás. Los tickets viejos
  // guardan su propio `productName`, así que el histórico no depende de esta fila.
  const products = (() => {
    const archived = archivedProductIdSet(d.products);
    if (!loaded('products')) return removeArchivedProducts(state.products || [], archived);
    // Un solo veto, y es este: `removeArchivedProducts` saca la fila archivada que
    // llega de la nube y la copia local que `replaceRemoteRecords` reintroduce
    // cuando el equipo tiene una edición pendiente de ese producto. Filtrar antes
    // `d.products` sería redundante (y taparía la segunda vía, que es la real).
    return removeArchivedProducts(
      replaceRemoteRecords(d.products || [], state.products || [], pendingProductIds)
        .filter(p => !pendingProductDeleteIds.has(p.id)),
      archived,
    );
  })();
  const categories = (() => {
    if (!loaded('categories')) return state.categories || [];
    const referenced = new Set((state.products || []).map(p => String(p.categoryId || '')).filter(Boolean));
    for (const product of products) if (product.categoryId) referenced.add(String(product.categoryId));
    const localIds = new Set((state.categories || []).map(c => c.id));
    const remoteRows = (d.categories || []).filter((c: any) =>
      c.active !== false || localIds.has(c.id) || referenced.has(c.id)
    );
    return replaceRemoteRecords(remoteRows, state.categories || [], pendingCategoryIds)
      .filter(c => !pendingCategoryDeleteIds.has(c.id));
  })();
  const customers = loaded('customers')
    ? mergeById(d.customers || [], state.customers || [], pendingCustomerIds)
        .filter(c => !pendingCustomerDeleteIds.has(String(c.id)))
    : state.customers || [];

  const IMAGE_MIGRATION_FLAG = 'palmyra:image-migration-done';
  if (typeof localStorage !== 'undefined' && !localStorage.getItem(IMAGE_MIGRATION_FLAG)) {
    const productsWithImages = products.filter((p: any) => p.image && p.image.startsWith('data:'));
    if (productsWithImages.length > 0) {
      import('../../services/imageCache').then(({ migrateProductImagesToIDB }) => {
        return migrateProductImagesToIDB(productsWithImages);
      }).then(() => {
        localStorage.setItem(IMAGE_MIGRATION_FLAG, '1');
      }).catch(() => {});
    }
  }

  const DAYS_TO_KEEP_HOT = 365;
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - DAYS_TO_KEEP_HOT);
  const cutoffIso = cutoff.toISOString();
  const hotTransactions = mergedTransactions.filter(
    (tx) => !tx.date || tx.date >= cutoffIso
  );

  if (mergedTransactions.length > hotTransactions.length) {
    void archiveOldTransactions(mergedTransactions, DAYS_TO_KEEP_HOT).then(() => {
      return getArchivedTransactionCount();
    }).then((count) => {
      useStore.setState({ archivedTransactionCount: count });
    }).catch(() => {});
  }

  return {
    branches,
    currentBranchId: nextBranchId,
    products,
    categories,
    users,
    customers,
    currencies: loaded('currencies') && Array.isArray(d.currencies) && d.currencies.length
      ? mergeUnique(d.currencies, state.currencies || [], { idKey: 'code' })
      : state.currencies,
    inventory: loaded('inventory')
      ? mergeBranchInventory(d.inventory, state.inventory || [], '', pendingInventoryKeys)
      : state.inventory,
    transactions: hotTransactions,
    cashSessions: mergedCashSessions,
    transfers: mergedTransfers,
    bankCards: loaded('banks') ? mergeById(d.bankCards || [], state.bankCards || []) : state.bankCards,
    bankTransactions: loaded('banks') ? mergeById(d.bankTransactions || [], state.bankTransactions || []) : state.bankTransactions,
    suppliers: loaded('suppliers') ? mergeById(d.suppliers || [], state.suppliers || []) : state.suppliers,
    supplierOrders: loaded('suppliers') ? mergeById(d.supplierOrders || [], state.supplierOrders || []) : state.supplierOrders,
    returns: loaded('extras') ? mergeById(d.returns || [], state.returns || []) : state.returns,
    warranties: loaded('extras') ? mergeById(d.warranties || [], state.warranties || []) : state.warranties,
    quotes: loaded('extras') ? mergeById(d.quotes || [], state.quotes || []) : state.quotes,
    timeShifts: loaded('extras') ? mergeById(d.timeShifts || [], state.timeShifts || []) : state.timeShifts,
    salarySettlements: loaded('extras') ? mergeById(d.salarySettlements || [], state.salarySettlements || []) : state.salarySettlements,
    inventoryAudits: loaded('extras') ? mergeById(d.inventoryAudits || [], state.inventoryAudits || []) : state.inventoryAudits,
    storeConfig: loaded('settings') && d.storeConfig ? { ...state.storeConfig, ...d.storeConfig } : state.storeConfig,
    receiptConfig: loaded('settings') && d.receiptConfig ? { ...state.receiptConfig, ...d.receiptConfig } : state.receiptConfig,
    lastTurnNumber: Math.max(Number(state.lastTurnNumber) || 0, Number(d.lastTurnNumber) || 0),
  };
}

// --- Hidratación inmediata desde el snapshot local -------------------------

type SnapshotSections = Partial<Record<keyof AppState, any[]>>;

function parsePersistedSnapshot(raw: string | null | undefined): any | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && parsed.state ? parsed.state : parsed;
  } catch {
    return null;
  }
}

/**
 * Rellena SOLO secciones vacías con el snapshot persistido. La nube puede
 * tardar; al reabrir la app el usuario ve sus datos de inmediato y el pull
 * solo añade/actualiza después.
 */
export function hydrateStoreFromSnapshot(state: AppState, snapshot: any): Partial<AppState> | null {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const patch: Record<string, any[]> = {};
  const arrays: Array<keyof SnapshotSections> = [
    'branches', 'categories', 'products', 'customers', 'inventory', 'transactions',
    'cashSessions', 'transfers', 'bankCards', 'bankTransactions', 'suppliers',
    'supplierOrders', 'returns', 'warranties', 'quotes', 'timeShifts',
    'salarySettlements', 'inventoryAudits', 'users', 'currencies'
  ];
  for (const key of arrays) {
    const local = (state as any)[key];
    const cached = snapshot[key];
    if ((!Array.isArray(local) || local.length === 0) && Array.isArray(cached) && cached.length) {
      patch[key as string] = cached;
    }
  }
  const nextBranchId = !state.currentBranchId && typeof snapshot.currentBranchId === 'string'
    ? snapshot.currentBranchId
    : undefined;
  if (!Object.keys(patch).length && !nextBranchId) return null;
  return { ...(patch as Partial<AppState>), ...(nextBranchId ? { currentBranchId: nextBranchId } : {}) };
}

async function hydrateCachedState(
  set: StoreSet,
  get: StoreGet,
  companyId: string,
  options?: BootstrapActionOptions
): Promise<boolean> {
  try {
    const scope = getPalmyraLocalScope();
    // Una caché de OTRA empresa nunca hidrata este ámbito.
    if (scope?.companyId && scope.companyId !== companyId) {
      console.warn('[PALMYRA] Arranque: la copia local pertenece a otra empresa; se ignora la caché ajena.');
      return false;
    }
    const raw = options?.localSnapshot !== undefined ? options.localSnapshot : await readLocalStateStorage();
    const snapshot = parsePersistedSnapshot(raw);
    if (!snapshot) return false;
    let applied = false;
    set((state) => {
      const patch = hydrateStoreFromSnapshot(state, snapshot);
      if (!patch) return {};
      applied = true;
      return patch;
    });
    return applied;
  } catch (error) {
    console.warn('[PALMYRA] Arranque: no se pudo hidratar la copia local.', error);
    return false;
  }
}

async function resolveBootstrapCompanyId(options?: BootstrapActionOptions): Promise<string> {
  const provided = options?.tenant?.companyId?.trim();
  if (provided) return provided;
  const { getActiveTenant } = await import('../../services/tenant');
  const tenant = await getActiveTenant();
  return tenant?.companyId?.trim() || '';
}

/**
 * Autocuración: si el ámbito local quedó sin catálogo pero la nube sí tiene
 * filas, se fuerza UNA descarga completa (sin cursores incrementales).
 */
function needsFullCatalogPull(state: AppState, d: any, report: BootstrapReport): boolean {
  const remoteCount = (key: string) => (Array.isArray(d?.[key]) ? d[key].length : 0);
  const localCount = (key: keyof AppState) => (Array.isArray((state as any)[key]) ? (state as any)[key].length : 0);
  const remoteHasCatalog = remoteCount('products') > 0 || remoteCount('categories') > 0 || remoteCount('branches') > 0;
  if (!remoteHasCatalog) return false;
  return (
    (remoteCount('products') > 0 && localCount('products') === 0) ||
    (remoteCount('categories') > 0 && localCount('categories') === 0) ||
    (remoteCount('branches') > 0 && localCount('branches') === 0)
  );
}

async function requestFullCloudPull(companyId: string, options?: BootstrapActionOptions): Promise<boolean> {
  try {
    const runFull = options?.fullPull || (async (id: string) => {
      const engine = await import('../../services/cloudSync/pullEngine');
      return engine.requestFullCloudPull(id, 'bootstrap-self-heal');
    });
    const outcome: any = await runFull(companyId);
    if (outcome === false || outcome === null) {
      console.info('[PALMYRA] Autocuración: no hay motor de descarga completo activo; se reintentará en el próximo arranque.');
      return false;
    }
    // Un lote que terminó en fallo NO curó nada: marcarla como intentada dejaba
    // el catálogo vacío hasta reiniciar la app.
    if (outcome?.status === 'failed') {
      console.warn('[PALMYRA] Autocuración: la descarga completa falló; se reintentará en el próximo arranque.', outcome?.error || 'sin detalle.');
      return false;
    }
    return true;
  } catch (error) {
    console.warn('[PALMYRA] Autocuración: la descarga completa falló.', error);
    return false;
  }
}

/**
 * Autocuración de traslados. La sección de traslados del arranque legado
 * aplica `status.not.in.(completed,cancelled)` sobre un enum que no tiene
 * esos valores (posted|cancelled|in_transit|received) y falla SIEMPRE con
 * 22P02, dejando el historial vacío aunque la nube tenga filas. Este camino
 * usa el pull sano de cloudSync (sin filtros de enum, con los estados
 * reales) y rellena el historial sin borrar trabajo local: las filas que la
 * nube no conoce (pendientes offline o caché antigua) se conservan.
 */
async function healTransferHistory(
  set: StoreSet,
  get: StoreGet,
  companyId: string,
  catalog: any,
  options?: BootstrapActionOptions
): Promise<void> {
  try {
    const runPull =
      options?.transferHistoryPull ||
      (async (id: string) => {
        const module = await import('../../services/cloudSync/transferHistory');
        // Reutiliza los nombres que el arranque ya trajo: 3 consultas menos.
        const productNames = new Map<string, string>();
        for (const p of Array.isArray(catalog?.products) ? catalog.products : []) {
          if (p?.id && typeof p.name === 'string') productNames.set(p.id, p.name);
        }
        const warehouseNames = new Map<string, string>();
        for (const b of Array.isArray(catalog?.branches) ? catalog.branches : []) {
          if (b?.id && typeof b.name === 'string') warehouseNames.set(b.id, b.name);
        }
        return module.pullTransferHistoryCorrected({
          tenant: { companyId: id },
          refs: { productNames, warehouseNames }
        });
      });
    const result = await runPull(companyId);
    if (!result || result.success !== true || !Array.isArray(result.transfers)) return;
    set((state) => {
      // Identidad operationId || id: un pendiente local cuya operación ya
      // llegó de la nube (misma operación, distinto id de fila) no debe
      // convivir con sus líneas remotas. Lo que la nube no conoce se conserva.
      // Los overrides de resoluciones ya confirmadas por la nube se aplican al
      // final: una fila legacy 'posted' (o resuelta sin líneas remotas) no
      // reaparece en tránsito.
      return {
        transfers: applyTransferStatusOverrides(
          mergeTransferLists(result.transfers, state.transfers || [])
        )
      };
    });
  } catch {
    // Se conserva la copia local; la autocuración se reintenta en el próximo arranque.
  }
}

/**
 * ¿Quedan filas locales 'en tránsito' cuya identidad no trajo el arranque?
 * El bootstrap legado acota su ventana (y omite cancelados antiguos): si la
 * nube ya resolvió un traslado que este equipo sigue viendo accionable, se
 * fuerza la autocuración con el pull completo para traer el estado real.
 */
export function hasUnresolvedTransitRows(
  local: readonly InventoryTransfer[],
  bootstrapTransfers: readonly InventoryTransfer[] | null | undefined
): boolean {
  const localTransit = (local || []).filter(t => t && t.status === 'in_transit');
  if (!localTransit.length) return false;
  const remoteIdentities = new Set(
    dedupeTransferRows(bootstrapTransfers || [])
      .map(t => transferIdentityKey(t))
      .filter(Boolean)
  );
  return localTransit.some(t => {
    const key = transferIdentityKey(t);
    return !key || !remoteIdentities.has(key);
  });
}

function buildBootstrapResult(report: BootstrapReport, data: any): SyncResult {
  const labels = Object.values(report.sections || {}).map(entry => entry.label);
  const failed = report.errors || [];
  if (!failed.length) {
    return {
      success: true,
      message: `Arranque: ${data.products?.length || 0} productos, ${data.branches?.length || 0} almacenes, ${data.categories?.length || 0} categorías.`,
      counts: {
        products: data.products?.length || 0,
        categories: data.categories?.length || 0,
        branches: data.branches?.length || 0,
        customers: data.customers?.length || 0,
        transactions: data.transactions?.length || 0,
        inventory: data.inventory?.length || 0,
      },
    };
  }
  const anyOk = (report.sections ? Object.values(report.sections) : []).some(entry => entry.ok);
  if (!anyOk) {
    // Nada llegó: se conserva TODO lo local y se informa el error real.
    return { success: false, message: failed[0].message, errors: failed.map(entry => `${entry.label}: ${entry.message}`) };
  }
  return {
    success: false,
    message: `Arranque parcial: ${failed.map(entry => entry.label).join(', ')} no se pudieron actualizar; se conserva la copia local.`,
    counts: {
      products: data.products?.length || 0,
      categories: data.categories?.length || 0,
      branches: data.branches?.length || 0,
      customers: data.customers?.length || 0,
      transactions: data.transactions?.length || 0,
      inventory: data.inventory?.length || 0,
      sections: labels.length,
    },
    errors: failed.map(entry => `${entry.label}: ${entry.message}`),
  };
}

async function runBootstrap(set: StoreSet, get: StoreGet, options?: BootstrapActionOptions): Promise<boolean> {
  const force = options?.force === true;
  if (!isOnlineNow(options)) {
    // Offline: se muestra la copia local y no se toca nada más.
    const offlineCompany = options?.tenant?.companyId || getPalmyraLocalScope()?.companyId || '';
    if (offlineCompany) await hydrateCachedState(set, get, offlineCompany, options);
    set({ syncResult: { success: false, message: 'Sin conexión: se muestra la copia local del equipo.' } });
    return false;
  }
  if (bootstrapInFlight) return bootstrapInFlight;

  const run = (async () => {
    try {
      // La empresa SIEMPRE se resuelve antes de pedir nada: sin ámbito no hay
      // arranque válido y nunca se cachea un snapshot vacío.
      const companyId = await resolveBootstrapCompanyId(options);
      if (!companyId) {
        set({ syncResult: { success: false, message: 'No se pudo resolver la empresa activa; se muestra la copia local.' } });
        return false;
      }
      if (bootstrapCompanyId && bootstrapCompanyId !== companyId) {
        // Cambio de empresa: los cursores y la ventana de gracia eran de otra.
        historyCursor = null;
        historyCursorId = null;
        historyExhausted = false;
        console.info('[PALMYRA] Arranque: empresa activa cambiada; se descarta el estado de sincronización anterior.');
      }
      bootstrapCompanyId = companyId;

      // 1) Mostrar ya lo que hay en disco, sin esperar a la red.
      await hydrateCachedState(set, get, companyId, options);

      if (!force && Date.now() - lastPullMomentMs(companyId) < BOOTSTRAP_COOLDOWN_MS) return false;

      const before = get();
      // La cola durable debe estar cargada ANTES del merge: el blindaje de una
      // venta `offlinePending` solo es legítimo si su item sigue realmente en
      // cola. Con la cola sin hidratar, ese blindaje no se levanta nunca y la
      // copia local vieja (a veces recortada) gana para siempre a la nube.
      await waitForOfflineQueueReady().catch(() => {});
      const { data, report } = await loadBootstrapData({
        supabase: options?.supabase,
        tenant: { companyId },
        now: options?.now,
        includeSaasUser: options?.supabase ? false : undefined,
      });

      // 2) Reemplazar solo las secciones que llegaron completas.
      set((state) => ({
        ...mergeBootstrapSnapshot(data, state, report),
        syncResult: buildBootstrapResult(report, data),
        ...(report.ok ? { lastSyncTime: new Date().toISOString() } : {}),
      }));

      // 2b) Autocuración de traslados: la sección del arranque falla siempre
      // por el filtro de enum inválido del camino legado; si este equipo no
      // tiene historial (o la sección falló) se rellena por el camino sano.
      const transfersSectionOk =
        !report?.sections?.transfers || report.sections.transfers.ok !== false;
      const staleTransit = hasUnresolvedTransitRows(before.transfers || [], data.transfers);
      if (!transfersSectionOk || (before.transfers || []).length === 0 || staleTransit) {
        await healTransferHistory(set, get, companyId, data, options);
      }

      const anySection = Object.values(report.sections).some(entry => entry.ok);
      if (report.ok) {
        bootstrapSuccessByCompany.set(companyId, Date.now());
        // Ventana truncada (tope de ventas alcanzado): el cursor de historial
        // debe arrancar en la venta MÁS ANTIGUA DESCARGADA, no en null. Con
        // null, el "cargar más" cortaba por la venta local más vieja (que puede
        // ser anterior a la ventana) y la franja truncada del medio no se
        // descargaba jamás: tickets desaparecidos entre páginas.
        const salesStatus = report.sections?.sales;
        const salesLimit = Number((data as any)?.window?.salesLimit || 0);
        const windowTruncated = salesStatus?.ok === true && salesLimit > 0 && Number(salesStatus.rows || 0) >= salesLimit;
        if (windowTruncated) {
          let oldestDownloaded: Transaction | null = null;
          for (const tx of data.transactions || []) {
            if (typeof tx?.date !== 'string' || !tx.date) continue;
            if (!oldestDownloaded || tx.date < oldestDownloaded.date) oldestDownloaded = tx;
          }
          historyCursor = oldestDownloaded?.date || null;
          historyCursorId = oldestDownloaded?.remoteId ? String(oldestDownloaded.remoteId) : null;
        } else {
          historyCursor = null;
          historyCursorId = null;
        }
        historyExhausted = false;
        recordSyncMoment('pull');
      }

      // 3) Autocuración: ámbito local vacío + nube con filas → pull completo.
      if (needsFullCatalogPull(before, data, report) && !selfHealDoneFor.has(companyId)) {
        console.info(
          `[PALMYRA] Autocuración: el catálogo local de ${companyId} estaba vacío y la nube tiene ` +
          `${data.products?.length || 0} productos / ${data.categories?.length || 0} categorías / ${data.branches?.length || 0} almacenes. ` +
          'Se fuerza una descarga completa sin cursores.'
        );
        // Se marca SOLO si la descarga ocurrió de verdad: con el motor aún sin
        // registrar (null) o con el lote fallido, marcarla cancelaba el
        // reintento y dejaba el equipo entero sin catálogo hasta reiniciar.
        if (await requestFullCloudPull(companyId, options)) selfHealDoneFor.add(companyId);
      }

      return report.ok || anySection;
    } catch (e: any) {
      // Un fallo de red no toca los datos locales: el POS sigue offline.
      set({ syncResult: { success: false, message: e?.message || 'No se pudo actualizar desde la nube' } });
      return false;
    } finally {
      bootstrapInFlight = null;
    }
  })();

  bootstrapInFlight = run;
  return run;
}


export function createSyncActions(set: StoreSet, get: StoreGet): any {
  return {
  refreshGlobalCatalogData: async () => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) return false;
    try {
      const res = await pullGlobalCatalogDataFromSupabase();
      if (!res.success || !res.data) return false;
      const d: any = res.data;
      set((state) => {
        const queue = getOfflineQueue();
        const pendingStoreConfig = [...queue]
          .filter(i => i.type === 'store_config' && i.data && typeof i.data === 'object')
          .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
          .at(-1)?.data;
        const pendingBranchIds = new Set(queue.filter(i => i.type === 'branch').map(i => i.data?.id).filter(Boolean));
        const pendingProductIds = new Set(queue.filter(i => i.type === 'product').map(i => i.data?.id).filter(Boolean));
         const pendingProductDeleteIds = new Set(queue.filter(i => i.type === 'product_delete').map(i => i.data?.id).filter(Boolean));
        const pendingCategoryIds = new Set(queue.filter(i => i.type === 'category').map(i => i.data?.id).filter(Boolean));
        const pendingCategoryDeleteIds = new Set(queue.filter(i => i.type === 'category_delete').map(i => i.data?.id).filter(Boolean));
        const pendingBranchDeleteIds = new Set(queue.filter(i => i.type === 'branch_delete').map(i => i.data?.id).filter(Boolean));
        const pendingUserIds = new Set(queue.filter(i => i.type === 'user').map(i => i.data?.id).filter(Boolean));
        const pendingUserDeleteIds = new Set(queue.filter(i => i.type === 'user_delete').map(i => i.data?.id).filter(Boolean));
        const pendingCurrencyCodes = new Set(queue.filter(i => i.type === 'currency' || i.type === 'currency_rate').map(i => i.data?.code).filter(Boolean));
        const archivedProductIds = archivedProductIdSet(d.products);
        const remoteProducts = (d.products || []).filter((p: any) => !isArchivedProduct(p));
        const validProductIds = new Set(remoteProducts.map((p: any) => p.id));
        const validCategoryIds = new Set((d.categories || []).map((x: any) => x.id));
        return {
          branches: replaceRemoteRecords(d.branches || [], state.branches || [], pendingBranchIds).filter(x => !pendingBranchDeleteIds.has(x.id)),
          categories: replaceRemoteRecords(d.categories || [], state.categories || [], pendingCategoryIds).filter(x => !pendingCategoryDeleteIds.has(x.id)),
          products: removeArchivedProducts(
            replaceRemoteRecords(remoteProducts, state.products || [], pendingProductIds)
              .filter(x => !pendingProductDeleteIds.has(x.id) && (
                validProductIds.has(x.id) || pendingProductIds.has(x.id)
              )),
            archivedProductIds,
          ),
          users: replaceRemoteRecords(d.users || [], state.users || [], pendingUserIds).filter((u: any) => !pendingUserDeleteIds.has(u.id)),
          currencies: Array.isArray(d.currencies) && d.currencies.length
            ? (() => {
                const currencyMap = new Map<string, Currency>((state.currencies || []).map(currency => [currency.code, currency]));
                for (const currency of d.currencies as Currency[]) currencyMap.set(currency.code, currency);
                for (const currency of state.currencies || []) {
                  if (pendingCurrencyCodes.has(currency.code)) currencyMap.set(currency.code, currency);
                }
                return Array.from(currencyMap.values());
              })()
            : state.currencies,
          fiscalConfigs: Array.isArray(pendingStoreConfig?.fiscalConfigs)
            ? pendingStoreConfig.fiscalConfigs
            : (Array.isArray(d.settings?.store_config?.fiscalConfigs)
              ? d.settings.store_config.fiscalConfigs
              : state.fiscalConfigs),
          receiptConfig: d.settings?.receipt_config ? { ...state.receiptConfig, ...d.settings.receipt_config } : state.receiptConfig,
          storeConfig: pendingStoreConfig
            ? { ...state.storeConfig, ...(d.settings?.store_config || {}), ...pendingStoreConfig }
            : (d.settings?.store_config ? { ...state.storeConfig, ...d.settings.store_config } : state.storeConfig),
        };
      });
      return true;
    } catch {
      return false;
    }
  },

  refreshBranchOperationalData: async (options) => {
    const branchId = get().currentBranchId;
    if (!branchId || (typeof navigator !== 'undefined' && !navigator.onLine)) return false;
    try {
      const res = await pullBranchOperationalDataFromSupabase(branchId, options);
      if (!res.success) return false;
      // El mapeo legado convierte `posted` en 'completed' y rompe el flujo de
      // recepción en dos fases. Se reemplaza por el historial con estados
      // reales (reutilizando los nombres ya traídos); si falla, se conserva
      // el resultado legado sin perder el resto del refresco.
      let remoteTransfers: any[] = Array.isArray(res.transfers) ? res.transfers : [];
      try {
        const productNames = new Map<string, string>();
        const warehouseNames = new Map<string, string>();
        for (const t of remoteTransfers) {
          if (t?.productId && t.productName) productNames.set(t.productId, t.productName);
          if (t?.fromBranchId && t.fromBranchName) warehouseNames.set(t.fromBranchId, t.fromBranchName);
          if (t?.toBranchId && t.toBranchName) warehouseNames.set(t.toBranchId, t.toBranchName);
        }
        const module = await import('../../services/cloudSync/transferHistory');
        const corrected = await module.pullTransferHistoryCorrected({
          branchId,
          refs: { productNames, warehouseNames }
        });
        if (corrected.success) remoteTransfers = corrected.transfers;
      } catch {
        // Se sigue con las filas legadas: mejor historial con estados aproximados que ninguno.
      }
      // Entradas ya desduplicadas para mergeBranchOperationalData, que usa la
      // clave id||operationId: un pendiente local (id = uuid) y sus líneas
      // remotas (id = id de línea) compartirían operationId pero no clave, y
      // convivirían duplicadas. Las remotas se desduplican por id (solape de
      // páginas) y las locales cuya operación ya llegó se descartan.
      const canonicalTransfers = dedupeTransferRows(remoteTransfers);
      set((state) => {
        const keptLocalTransfers = filterLocalTransfers(state.transfers || [], canonicalTransfers);
        // Este refresco es deliberadamente parcial (ventas/sesiones/transferencias
        // recientes). Nunca debe borrar historial local antiguo solo porque no
        // entró en el límite de la consulta. Las operaciones que aún viven en la
        // cola durable conservan su versión local hasta que Supabase las confirme.
        const merged = mergeBranchOperationalData({
          remote: { ...res, transfers: canonicalTransfers },
          local: {
            inventory: state.inventory || [],
            transactions: state.transactions || [],
            cashSessions: state.cashSessions || [],
            transfers: keptLocalTransfers,
            returns: (state as any).returns || [],
            supplierOrders: (state as any).supplierOrders || []
          },
          branchId,
          queue: getOfflineQueue()
        });
        return {
          transactions: merged.transactions,
          cashSessions: merged.cashSessions,
          transfers: applyTransferStatusOverrides(merged.transfers),
          inventory: merged.inventory
        };
      });
      recordSyncMoment('pull');
      return true;
    } catch {
      return false;
    }
  },

  refreshBranchInventory: async () => {
    const branchId = get().currentBranchId;
    if (!branchId || (typeof navigator !== 'undefined' && !navigator.onLine)) return false;
    try {
      const res = await pullBranchInventoryFromSupabase(branchId);
      if (!res.success) return false;
      const state = get();
      const pendingInventoryKeys = collectPendingInventoryKeys(getOfflineQueue(), {
        transactions: state.transactions || [],
        returns: (state as any).returns || [],
        supplierOrders: (state as any).supplierOrders || []
      });
      set({ inventory: mergeBranchInventory(res.inventory, state.inventory || [], branchId, pendingInventoryKeys) });
      recordSyncMoment('pull');
      return true;
    } catch {
      return false;
    }
  },

  bootstrapPosFromSupabase: async () => {
    // Antes descargaba todo el historial. Ahora usa el arranque acotado.
    return runBootstrap(set, get);
  },

  /**
   * Único arranque permitido: catálogo pequeño + ventana operativa reciente.
   * Nunca llama a syncWithSupabase ni descarga historial completo.
   */
  bootstrapCloudData: async (options?: BootstrapActionOptions) => {
    return runBootstrap(set, get, options);
  },

  /** Página siguiente de ventas antiguas (keyset por created_at), bajo demanda. */
  loadOlderSalesHistory: async (options?: { limit?: number }) => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { added: 0, hasMore: !historyExhausted };
    }
    if (historyExhausted) return { added: 0, hasMore: false };
    const beforeIso = historyCursor || oldestTransactionIso(get().transactions || []);
    // El cursor en tupla solo vale si lo puso el arranque (venta descargada
    // más antigua). Partiendo de la venta local no conocemos el id remoto.
    const beforeId = historyCursor ? historyCursorId : null;
    try {
      const page = await pullSalesHistoryPage({
        beforeIso,
        beforeId,
        limit: options?.limit ?? HISTORY_PAGE_DEFAULT_LIMIT,
      });
      historyCursor = page.nextBefore || beforeIso;
      historyCursorId = page.nextBeforeId || null;
      historyExhausted = !page.hasMore;
      if (!page.transactions.length) return { added: 0, hasMore: false };
      set((state) => {
        const protectedIds = collectPendingTransactionIds(getOfflineQueue());
        const map = new Map<string, Transaction>();
        for (const tx of state.transactions || []) map.set(String(tx.id), tx);
        // Antíndice de ids remotos: la misma venta puede llegar claveada por
        // ticket_id localmente y por uuid remoto (o al revés). Sin esto, la
        // página de historial duplicaba el ticket bajo el segundo id.
        const knownRemoteIds = new Set<string>();
        for (const tx of map.values()) {
          const rid = (tx as any)?.remoteId ? String((tx as any).remoteId) : '';
          if (rid) knownRemoteIds.add(rid);
        }
        for (const tx of page.transactions) {
          const key = String(tx.id);
          const rid = (tx as any).remoteId ? String((tx as any).remoteId) : '';
          if (map.has(key)) continue;
          if (protectedIds.has(key) || (rid && protectedIds.has(rid))) continue;
          if (rid && knownRemoteIds.has(rid)) continue;
          map.set(key, tx);
          if (rid) knownRemoteIds.add(rid);
        }
        return { transactions: Array.from(map.values()) };
      });
      return { added: page.transactions.length, hasMore: page.hasMore };
    } catch {
      return { added: 0, hasMore: !historyExhausted };
    }
  },


  syncWithSupabase: async () => {
    // El botón manual, el `online`, el tick del runner y la pantalla de salud
    // podían lanzar dos lecturas a la vez: ambas ponían `isSyncing` y ganaba la
    // que terminara último, no la más reciente. Se comparte la tarea en vuelo.
    if (syncInFlight) return syncInFlight;
    const task = (async (): Promise<SyncResult> => {
      set({ isSyncing: true });
      try {
        const { data, result } = await pullAllFromSupabase();
        if (result.success && data) {
          set((state) => ({
            ...buildSupabaseSyncState(data, state),
            lastSyncTime: new Date().toISOString(),
            syncResult: result,
            isSyncing: false
          }));
        } else {
          set({ isSyncing: false, syncResult: result });
        }
        if (result.success) {
          recordSyncMoment('pull');
          get().reconcileBankBalances().catch(() => {});
        }
        return result;
      } catch (e: any) {
        const errRes: SyncResult = { success: false, message: e?.message || 'Error al sincronizar con Supabase' };
        set({ isSyncing: false, syncResult: errRes });
        return errRes;
      }
    })();
    syncInFlight = task;
    void task.finally(() => {
      if (syncInFlight === task) syncInFlight = null;
    });
    return task;
  },
  };
}