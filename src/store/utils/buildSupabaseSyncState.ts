import type { AppState } from "../storeTypes";
import type { InventoryLevel } from "../../types";
import { getOfflineQueue } from "../../services/offlineQueue";
import { replaceRemoteRecords, keepLocalTransactionFields } from "./replaceRemoteRecords";
import { mergeUnique, applySessionBusinessDate } from "./syncMerges";
import { collectPendingInventoryKeys } from "./offlineProtection";
import { archivedProductIdSet, isArchivedProduct, removeArchivedProducts } from "../../utils/catalogVisibility";

type SyncSnapshot = any;

/**
 * Reconciles a full Supabase snapshot with local state while preserving durable
 * offline operations until the server confirms them.
 */
export function buildSupabaseSyncState(
  data: SyncSnapshot,
  state: AppState
): Partial<AppState> {

// --- 1. Sucursales ---
const offlineQueueSnapshot = getOfflineQueue();
const offlineQueuedBranchItems = offlineQueueSnapshot.filter(i => i.type === 'branch');
const offlineQueuedBranchIds = new Set(offlineQueuedBranchItems.map(i => i.data?.id).filter(Boolean));
const offlineDeletedBranchIds = new Set(offlineQueueSnapshot.filter(i => i.type === 'branch_delete').map(i => i.data?.id).filter(Boolean));

const mergedBranches = mergeUnique(data.branches, state.branches || [], { offlineIds: offlineQueuedBranchIds });

// Purge: Si recibimos datos de Supabase, eliminar locales que no estén en Supabase Y no estén en la cola offline
const finalBranches = (data.branches && data.branches.length > 0)
  ? mergedBranches.filter(b =>
      !offlineDeletedBranchIds.has(b.id) &&
      (data.branches.some((sb: any) => sb.id === b.id) ||
      offlineQueuedBranchIds.has(b.id))
    )
  : mergedBranches.filter(b => !offlineDeletedBranchIds.has(b.id));

const validBranchIds = new Set(finalBranches.map(b => b.id));

let nextBranchId = state.currentBranchId;
if (!nextBranchId || !validBranchIds.has(nextBranchId)) {
  nextBranchId = finalBranches[0]?.id || '';
}

// --- 2. Transacciones ---
const offlineQueueSnapshotTx = getOfflineQueue();
const offlineQueuedTxIds = new Set(
  offlineQueueSnapshotTx.filter(i => i.type === 'transaction' || i.type === 'void_transaction').map(i => String(i.data?.id || '')).filter(Boolean)
);
const offlinePendingTxIds = new Set(
  (state.transactions || []).filter((tx: any) => tx.offlinePending === true).map((tx: any) => String(tx.id || '')).filter(Boolean)
);
const protectedTxIds = new Set([...offlineQueuedTxIds, ...offlinePendingTxIds]);
// Nunca purgar una venta local únicamente porque una lectura remota
// todavía no la devuelve. Entre commits/realtime/reconexiones puede
// existir una ventana de consistencia y esa purga era precisamente la
// causa de que un ticket apareciera en Reportes y luego desapareciera:
// `replaceRemoteRecords` descartaba toda venta ausente del remoto (y el
// pull completo filtra `voided`, pagina por offset y puede ir por detrás
// del materializador). Ahora las ventas locales se conservan siempre; las
// que llegan de la nube reemplazan a su copia local solo si no la degradan
// (sin total 0, sin perder líneas/pagos/turno/vendedor), y los borrados
// legítimos llegan como lápidas (`deletedAt`).
const transactionMap = new Map<string, any>();
for (const tx of state.transactions || []) {
  if (tx?.id != null) transactionMap.set(String(tx.id), tx);
}
const localTxKeyByRemoteId = new Map<string, string>();
for (const [key, tx] of transactionMap) {
  const rid = tx?.remoteId ? String(tx.remoteId) : '';
  if (rid) localTxKeyByRemoteId.set(rid, key);
}
for (const remoteTx of data.transactions || []) {
  if (remoteTx?.id == null) continue;
  const key = String(remoteTx.id);
  const rid = remoteTx.remoteId ? String(remoteTx.remoteId) : '';
  const aliasKey = rid && rid !== key ? localTxKeyByRemoteId.get(rid) : undefined;
  const localTx: any = transactionMap.get(key) ?? (aliasKey ? transactionMap.get(aliasKey) : undefined);
  const localProtected = !!localTx && (protectedTxIds.has(String(localTx.id)) || (!!localTx.remoteId && protectedTxIds.has(String(localTx.remoteId))));
  if (localProtected || protectedTxIds.has(key) || (!!rid && protectedTxIds.has(rid))) continue;
  if (localTx?.deletedAt) continue;
  const incomingTx = keepLocalTransactionFields(remoteTx, localTx) ?? remoteTx;
  if (aliasKey && aliasKey !== key) transactionMap.delete(aliasKey);
  transactionMap.set(key, incomingTx);
}
const mergedTransactionsRaw = Array.from(transactionMap.values());

// --- 3. Sesiones ---
const offlineQueuedSessionIds = new Set(
  getOfflineQueue().filter(i => i.type === 'cash_session').map(i => String(i.data?.id || '')).filter(Boolean)
);
const mergedCashSessionsRaw = replaceRemoteRecords(data.cashSessions, state.cashSessions || [], offlineQueuedSessionIds);
const mergedCashSessions = Array.isArray(data.cashSessions) && data.cashSessions.length > 0
  ? mergedCashSessionsRaw.filter(cs => data.cashSessions.some((ss: any) => ss.id === cs.id) || offlineQueuedSessionIds.has(String(cs.id)))
  : mergedCashSessionsRaw;

// La fecha de negocio vive en el turno (metadata remota). Una venta sin
// `businessDate` propio hereda la de su turno para que otro equipo vea la
// fecha retroactiva elegida al arquear y no el día de captura.
const mergedTransactions = applySessionBusinessDate(mergedTransactionsRaw, mergedCashSessions);

// --- 4. Clientes ---
const customerQueue = getOfflineQueue();
const offlineQueuedCustomerIds = new Set(
  customerQueue
    .filter(i => i.type === 'customer' || i.type === 'customer_delete')
    .map(i => i.data?.id)
    .filter(Boolean)
);
const offlineDeletedCustomerIds = new Set(
  customerQueue
    .filter(i => i.type === 'customer_delete')
    .map(i => String(i.data?.id || ''))
    .filter(Boolean)
);
const mergedCustomers = replaceRemoteRecords(data.customers, state.customers || [], offlineQueuedCustomerIds)
  .filter(customer => !offlineDeletedCustomerIds.has(String(customer.id)));

// --- 5. Devoluciones ---
const offlineQueuedReturnIds = new Set(
  getOfflineQueue().filter(i => i.type === 'return' || i.type === 'return_complete').map(i => String(i.data?.id || '')).filter(Boolean)
);
const mergedReturnsRaw = replaceRemoteRecords(data.returns, state.returns || [], offlineQueuedReturnIds);
const mergedReturns = Array.isArray(data.returns) && data.returns.length > 0
  ? mergedReturnsRaw.filter(r => data.returns.some((sr: any) => sr.id === r.id) || offlineQueuedReturnIds.has(String(r.id)))
  : mergedReturnsRaw;

// --- 6. Inventario (Deduplicación por combinación única) ---
// Borrar un producto no borra su fila en la nube: `palmyra_archive_product` deja
// `status='archived'` y la fila sigue llegando en cada pull. Esos ids se vetan del
// catálogo y de su stock, que es lo que `deleteProduct` hace en el equipo que
// borra; sin el veto, el producto reaparece en los demás equipos tras sincronizar.
const archivedProductIds = archivedProductIdSet(data.products);

// An empty inventory response during reconnect is not authoritative:
// keep the last local snapshot instead of blanking the POS.
const hasRemoteInventory = Array.isArray(data.inventory) && data.inventory.length > 0;
const baseInv = hasRemoteInventory ? data.inventory : (state.inventory || []);
const invMap = new Map<string, InventoryLevel>();
baseInv.forEach(inv => {
  const key = `${inv.productId}_${inv.branchId}_${inv.variantLabel || ''}`;
  invMap.set(key, inv);
});

// Si una operación de inventario sigue en la cola, su valor local es el
// estado que todavía no está confirmado por Supabase. Conservamos esa fila
// durante el merge para evitar que un snapshot remoto anterior la revierta.
const pendingInventoryKeys = collectPendingInventoryKeys(getOfflineQueue(), {
  transactions: state.transactions || [],
  returns: state.returns || [],
  supplierOrders: state.supplierOrders || []
});

// Si una operación todavía está pendiente, su snapshot local ya
// incluye el movimiento optimista. No basta con conservar la fila:
// debemos conservar también SU CANTIDAD para que un pull remoto
// retrasado no haga retroceder visualmente el inventario.
const localInventoryByKey = new Map<string, InventoryLevel>();
for (const localInv of state.inventory || []) {
  const key = `${localInv.productId}_${localInv.branchId}_${localInv.variantLabel || ''}`;
  if (pendingInventoryKeys.has(key)) localInventoryByKey.set(key, localInv);
}
for (const [key, localInv] of localInventoryByKey) {
  invMap.set(key, localInv);
}

let mergedInventory = Array.from(invMap.values()).filter(inv =>
  !inv.branchId || validBranchIds.has(inv.branchId)
);
if (data.inventory && data.inventory.length > 0) {
  const supabaseInvKeys = new Set(
    data.inventory.map((si: any) =>
      `${si.product_id || si.productId}_${si.branch_id || si.branchId}_${si.variant_label || si.variantLabel || ''}`
    )
  );
  mergedInventory = mergedInventory.filter(inv => {
    if (archivedProductIds.has(String(inv.productId))) return false;
    const key = `${inv.productId}_${inv.branchId}_${inv.variantLabel || ''}`;
    return supabaseInvKeys.has(key) || pendingInventoryKeys.has(key);
  });
}

// --- 7. Otros (Deduplicación simple por ID o clave única) ---
const pendingProductIds = new Set(getOfflineQueue().filter(i => i.type === 'product').map(i => i.data?.id).filter(Boolean));
 const pendingProductDeleteIds = new Set(getOfflineQueue().filter(i => i.type === 'product_delete').map(i => i.data?.id).filter(Boolean));
const pendingCategoryIds = new Set(getOfflineQueue().filter(i => i.type === 'category').map(i => i.data?.id).filter(Boolean));
const pendingCategoryDeleteIds = new Set(getOfflineQueue().filter(i => i.type === 'category_delete').map(i => i.data?.id).filter(Boolean));
const mergedProducts = mergeUnique(data.products, state.products || []);
// A successful remote snapshot may omit a newly-created offline product.
// Keep it until its durable product operation is confirmed remotely.
const finalProducts = Array.isArray(data.products)
  ? mergedProducts.filter(p =>
      !archivedProductIds.has(String(p.id)) &&
      !isArchivedProduct(p) &&
      !pendingProductDeleteIds.has(p.id) &&
      (data.products.some((sp: any) => sp.id === p.id && !isArchivedProduct(sp)) || pendingProductIds.has(p.id))
    )
  : removeArchivedProducts(mergedProducts, archivedProductIds);

const mergedCategories = mergeUnique(data.categories, state.categories || []);
const finalCategories = (Array.isArray(data.categories) && data.categories.length > 0)
  ? mergedCategories.filter(c => !pendingCategoryDeleteIds.has(c.id) && (data.categories.some((sc: any) => sc.id === c.id) || pendingCategoryIds.has(c.id)))
  : mergedCategories.filter(c => !pendingCategoryDeleteIds.has(c.id));

const pendingUserIds = new Set(getOfflineQueue().filter(i => i.type === 'user').map(i => String(i.data?.id || i.actionId)));
const mergedUsers = mergeUnique(data.users, state.users || []);
// Conservar también usuarios creados/editados offline hasta que su
// operación durable sea confirmada por Supabase.
const finalUsers = (Array.isArray(data.users) && data.users.length > 0)
  ? mergedUsers.filter(u =>
      data.users.some((su: any) => su.id === u.id) ||
      pendingUserIds.has(String(u.id)) ||
      u.id.startsWith('admin-') ||
      u.id.startsWith('employee-')
    )
  : mergedUsers;

const mergedBankCards = replaceRemoteRecords(data.bankCards, state.bankCards || [], new Set(getOfflineQueue().filter(i => i.type === 'bank_card').map(i => String(i.data?.id || i.actionId))));
const mergedBankTransactions = replaceRemoteRecords(data.bankTransactions, state.bankTransactions || [], new Set(getOfflineQueue().filter(i => i.type === 'bank_transaction' || i.type === 'bank_transaction_delete' || i.type === 'bank_internal_transfer_delete').map(i => String(i.data?.id || i.data?.operationId || i.actionId))));
const supplierQueue = getOfflineQueue();
const pendingSupplierIds = new Set(supplierQueue.filter(i => i.type === 'supplier').map(i => String(i.data?.id || i.actionId)));
const deletedSupplierIds = new Set(supplierQueue.filter(i => i.type === 'supplier_delete').map(i => String(i.data?.id || i.actionId)));
const mergedSuppliers = replaceRemoteRecords(data.suppliers, state.suppliers || [], new Set([...pendingSupplierIds, ...deletedSupplierIds]));
const filteredSuppliers = mergedSuppliers.filter(s => !deletedSupplierIds.has(String(s.id)));
const mergedSupplierOrders = replaceRemoteRecords(data.supplierOrders, state.supplierOrders || [], new Set(getOfflineQueue().filter(i => i.type === 'supplier_order').map(i => String(i.data?.id || i.actionId))));
const mergedCurrencies = mergeUnique(data.currencies, state.currencies || [], { idKey: 'code' });
const pendingTransferIds = new Set<string>();
for (const q of getOfflineQueue()) {
  if (q.type === 'transfer') {
    pendingTransferIds.add(String(q.data?.id || q.data?.operationId || q.actionId));
  } else if (q.type === 'transfer_bulk') {
    for (const op of Array.isArray(q.data?.items) ? q.data.items : []) {
      if (op?.operationId) pendingTransferIds.add(String(op.operationId));
    }
  } else if (q.type === 'transfer_receive' || q.type === 'transfer_cancel') {
    for (const operationId of Array.isArray(q.data?.operationIds) ? q.data.operationIds : []) {
      if (operationId) pendingTransferIds.add(String(operationId));
    }
  }
}
const mergedTransfers = replaceRemoteRecords(
  data.transfers,
  state.transfers || [],
  pendingTransferIds
);
const mergedWarranties = replaceRemoteRecords(data.warranties, state.warranties || [], new Set(getOfflineQueue().filter(i => i.type === 'warranty').map(i => String(i.data?.id || i.actionId))));
const pendingQuoteDeletes = new Set(
  getOfflineQueue()
    .filter(i => i.type === 'quote_delete')
    .map(i => String(i.data?.id || i.actionId))
);
const remoteQuotesWithoutDeletes = (data.quotes || []).filter((quote: any) => !pendingQuoteDeletes.has(String(quote?.id)));
const localQuotesWithoutDeletes = (state.quotes || []).filter((quote: any) => !pendingQuoteDeletes.has(String(quote?.id)));
const mergedQuotes = replaceRemoteRecords(
  remoteQuotesWithoutDeletes,
  localQuotesWithoutDeletes,
  new Set(getOfflineQueue().filter(i => i.type === 'quote').map(i => String(i.data?.id || i.actionId)))
);
const mergedTimeShifts = replaceRemoteRecords(data.timeShifts, state.timeShifts || [], new Set(getOfflineQueue().filter(i => i.type === 'time_shift').map(i => String(i.data?.id || i.actionId))));
const mergedSalarySettlements = replaceRemoteRecords(data.salarySettlements, state.salarySettlements || [], new Set(getOfflineQueue().filter(i => i.type === 'salary_settlement').map(i => String(i.data?.id || i.actionId))));

const updatedCurrentUser = state.currentUser
  ? (finalUsers.find((u: any) => u.id === state.currentUser?.id) || state.currentUser)
  : null;

return {
  products: finalProducts,
  categories: finalCategories,
  inventory: mergedInventory,
  branches: finalBranches,
  currentBranchId: nextBranchId,
  users: finalUsers,
  currentUser: updatedCurrentUser,
  bankCards: mergedBankCards,
  bankTransactions: mergedBankTransactions,
  customers: mergedCustomers,
  suppliers: filteredSuppliers,
  supplierOrders: mergedSupplierOrders,
  currencies: mergedCurrencies,
  transactions: mergedTransactions,
  cashSessions: mergedCashSessions,
  transfers: mergedTransfers,
  warranties: mergedWarranties,
  returns: mergedReturns,
  quotes: mergedQuotes,
  timeShifts: mergedTimeShifts,
  salarySettlements: mergedSalarySettlements,
  receiptConfig: data.receiptConfig ? { ...state.receiptConfig, ...data.receiptConfig } : state.receiptConfig,
  storeConfig: data.storeConfig ? { ...state.storeConfig, ...data.storeConfig } : state.storeConfig,
  lastTurnNumber: data.lastTurnNumber !== undefined ? Math.max(state.lastTurnNumber, data.lastTurnNumber) : state.lastTurnNumber,
  lastDisplayTurnNumber: data.lastDisplayTurnNumber !== undefined ? Math.max(state.lastDisplayTurnNumber || 0, data.lastDisplayTurnNumber) : state.lastDisplayTurnNumber
};
}
