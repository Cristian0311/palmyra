import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Regresión del bug «los productos que borré reaparecen en el inventario del otro
 * móvil» (medido por el dueño, 2026-12-13).
 *
 * Borrar un producto no borra la fila en Supabase: `palmyra_archive_product`
 * (migración 20261007153500) deja `status='archived'` para que el borrado sea
 * idempotente entre equipos. La fila, por tanto, SIGUE llegando en cada pull. El
 * merge de `mergeBootstrapSnapshot` la rescataba cuando el equipo ya la tenía o
 * cuando una venta vieja la citaba — y eso es exactamente lo que hacía volver el
 * producto en los demás teléfonos. Los tickets guardan su propio `productName`,
 * así que el histórico no necesita la fila de catálogo.
 *
 * La memoria del equipo que borra (`deleteProduct`) quita producto y stock a la
 * vez; el resto de equipos tiene que converger al mismo estado, no a uno mejor.
 */

(globalThis as any).__VITE_ENV__ = {};
const LOADER = [
  'export async function load(url, context, nextLoad) {',
  '  const r = await nextLoad(url, context);',
  '  if (url.includes("/src/") && r && r.source) {',
  '    const text = r.source.toString();',
  '    if (text.includes("import.meta.env")) {',
  '      return { ...r, source: text.replaceAll("import.meta.env", "(import.meta.env ?? globalThis.__VITE_ENV__)") };',
  '    }',
  '  }',
  '  return r;',
  '}'
].join('\n');
register('data:text/javascript;charset=utf-8,' + encodeURIComponent(LOADER));

const visibilityModule = await import(
  pathToFileURL(resolve(process.cwd(), 'src/utils/catalogVisibility.ts')).href
);
const syncActionsModule = await import(
  pathToFileURL(resolve(process.cwd(), 'src/store/actions/syncActions.ts')).href
);
const buildModule = await import(
  pathToFileURL(resolve(process.cwd(), 'src/store/utils/buildSupabaseSyncState.ts')).href
);

const { isArchivedProduct, archivedProductIdSet, removeArchivedProducts } = visibilityModule;
const { mergeBootstrapSnapshot } = syncActionsModule;
const { buildSupabaseSyncState } = buildModule;

const ARCHIVED = {
  id: 'prod-bajo', name: 'Artículo retirado', sku: 'RET-1', price: 7, cost: 3,
  categoryId: 'cat-1', status: 'archived',
};
const ACTIVE = {
  id: 'prod-vivo', name: 'Artículo en venta', sku: 'VEN-1', price: 10, cost: 5,
  categoryId: 'cat-1', status: 'active',
};

function emptyState(overrides: Record<string, any> = {}) {
  return {
    transactions: [], cashSessions: [], transfers: [], branches: [], users: [], products: [],
    categories: [], customers: [], currencies: [], inventory: [], bankCards: [], bankTransactions: [],
    suppliers: [], supplierOrders: [], returns: [], warranties: [], quotes: [], timeShifts: [],
    salarySettlements: [], inventoryAudits: [], storeConfig: {}, receiptConfig: {},
    lastTurnNumber: 0, currentBranchId: 'wh-1', syncResult: null, lastSyncTime: null,
    ...overrides,
  } as any;
}

test('la marca de borrado de la nube se reconoce solo en el estado canónico', () => {
  assert.equal(isArchivedProduct({ status: 'archived' }), true);
  assert.equal(isArchivedProduct({ status: ' Archived ' }), true, 'la nube puede traer el estado con espacios');
  assert.equal(isArchivedProduct({ status: 'active' }), false);
  assert.equal(isArchivedProduct({}), false, 'un producto local sin estado sigue siendo catálogo');
  assert.equal(isArchivedProduct(null), false);
  assert.deepEqual([...archivedProductIdSet([ACTIVE, ARCHIVED, { id: 'sin-estado' }])], ['prod-bajo']);
  assert.equal(archivedProductIdSet(undefined).size, 0, 'sin payload no se vetoa nada');
  assert.deepEqual(removeArchivedProducts([ACTIVE, ARCHIVED], new Set()).map(p => p.id), ['prod-vivo']);
});

test('el merge del arranque no revive un producto borrado desde otro equipo', () => {
  // Device B: tenía el producto sincronizado (estado 'active' local) y una venta
  // vieja que lo cita. Antes ambas condiciones lo rescataban.
  const state = emptyState({
    products: [{ ...ACTIVE }, { ...ARCHIVED, status: 'active' }],
    transactions: [
      { id: 'tx-1', branchId: 'wh-1', sessionId: 's-1', status: 'completed', total: 7,
        items: [{ productId: 'prod-bajo', productName: 'Artículo retirado', quantity: 1, price: 7 }] },
    ],
  });
  const patch: any = mergeBootstrapSnapshot(
    { products: [ACTIVE, ARCHIVED], transactions: state.transactions },
    state,
  );
  const ids = (patch.products || []).map((p: any) => p.id);
  assert.ok(!ids.includes('prod-bajo'), 'el archivado remoto manda sobre la copia local y sobre la venta histórica');
  assert.ok(ids.includes('prod-vivo'), 'el catálogo vigente no se toca');
  assert.equal(
    (patch.transactions || []).find(t => t.id === 'tx-1')?.items?.[0]?.productName,
    'Artículo retirado',
    'el ticket conserva su nombre aunque el producto salga del catálogo',
  );
});

test('una sección de productos caída conserva el catálogo local sin inventar archivados', () => {
  const state = emptyState({ products: [{ ...ACTIVE, status: 'active' }, { ...ARCHIVED }] });
  const patch: any = mergeBootstrapSnapshot({}, state, {
    sections: { products: { ok: false, label: 'Productos', count: 0, error: 'fallo simulado' } },
  } as any);
  assert.deepEqual((patch.products || []).map((p: any) => p.id), ['prod-vivo'],
    'sin payload nuevo solo se aplica la marca archivada que ya venía del equipo');
});

test('el snapshot completo vetoa el producto archivado y su stock', () => {
  const state = emptyState({
    products: [{ ...ACTIVE }, { ...ARCHIVED, status: 'active' }],
    inventory: [
      { id: 'inv-1', productId: 'prod-bajo', branchId: 'wh-1', quantity: 5, minQuantity: 0 },
      { id: 'inv-2', productId: 'prod-vivo', branchId: 'wh-1', quantity: 9, minQuantity: 1 },
    ],
  });
  const data = {
    branches: [{ id: 'wh-1', name: 'Centro', isActive: true }],
    categories: [{ id: 'cat-1', name: 'General' }],
    products: [ACTIVE, ARCHIVED],
    inventory: [
      { productId: 'prod-bajo', branchId: 'wh-1', quantity: 5 },
      { productId: 'prod-vivo', branchId: 'wh-1', quantity: 9 },
    ],
    customers: [], transactions: [], cashSessions: [], returns: [], transfers: [],
    users: [], currencies: [], bankCards: [], bankTransactions: [], suppliers: [],
    supplierOrders: [], warranties: [], quotes: [], timeShifts: [], salarySettlements: [],
    inventoryAudits: [],
  };
  const patch: any = buildSupabaseSyncState(data, state);
  assert.deepEqual((patch.products || []).map((p: any) => p.id), ['prod-vivo'],
    'el catálogo converge al mismo estado que tiene el equipo que borró');
  assert.deepEqual((patch.inventory || []).map((i: any) => i.productId), ['prod-vivo'],
    'el stock del producto borrado desaparece con él, como hace deleteProduct en local');
});

test('una edición pendiente sobre un producto que la nube archivó no reabre el borrado', async () => {
  const queueModule = await import(
    pathToFileURL(resolve(process.cwd(), 'src/services/offlineQueue.ts')).href
  );
  // Device B dejó una modificación sin subir del producto que despues otro equipo
  // borró. `replaceRemoteRecords` reintroduce esa copia local por estar pendiente;
  // el veto de archivados tiene que poder más que la protección de pendientes.
  const edited = { ...ARCHIVED, status: 'active', price: 12 };
  const state = emptyState({ products: [edited] });
  queueModule.setOfflineQueueMemory([
    { id: 'q-2', type: 'product', data: edited, actionId: edited.id, timestamp: '2026-12-13T00:00:00.000Z' },
  ]);
  try {
    const patch: any = mergeBootstrapSnapshot({ products: [ACTIVE, ARCHIVED] }, state);
    const ids = (patch.products || []).map((p: any) => p.id);
    assert.deepEqual(ids, ['prod-vivo'], 'el borrado remoto gana a la edición offline pendiente');
  } finally {
    queueModule.setOfflineQueueMemory([]);
  }
});

// El refresco legado (`refreshGlobalCatalogData`) hace el mismo veto pero dentro de
// una closure del store, sin inyección de cliente: no es llamable desde un test.
// Se sujeta por estructura para que no se oxide en silencio si alguien toca la capa.
test('el refresco legado mantiene el veto de archivados en su merge de productos', () => {
  const src = readFileSync(resolve(process.cwd(), 'src/store/actions/syncActions.ts'), 'utf8')
    .replace(/\r\n?/g, '\n');
  const start = src.indexOf('refreshGlobalCatalogData:');
  assert.ok(start > 0, 'la acción de refresco legado sigue en syncActions');
  const region = src.slice(start, start + 3000);
  const productsAt = region.indexOf('\n          products:');
  assert.ok(productsAt > 0, 'el merge del refresco legado sigue asignando products');
  const productsBlock = region.slice(productsAt, productsAt + 400);
  assert.match(
    productsBlock,
    /\n {10}products: removeArchivedProducts\(/,
    'products del refresco legado debe pasar por removeArchivedProducts',
  );
  assert.match(
    region.slice(0, productsAt),
    /const remoteProducts[\s\S]{0,120}!isArchivedProduct/,
    'las filas remotas del refresco legado se filtran por el mismo predicado canónico',
  );
});

test('un producto creado offline y todavía no confirmado no se pierde', async () => {
  const queueModule = await import(
    pathToFileURL(resolve(process.cwd(), 'src/services/offlineQueue.ts')).href
  );
  const nuevo = { id: 'prod-nuevo', name: 'Alta local', sku: 'NEW-1', price: 3, cost: 1, categoryId: 'cat-1' };
  const state = emptyState({ products: [nuevo] });
  // La protección viene de la cola durable: mientras el alta no esté confirmada
  // por Supabase, el pull no puede borrarla.
  queueModule.setOfflineQueueMemory([
    { id: 'q-1', type: 'product', data: nuevo, actionId: nuevo.id, timestamp: '2026-12-13T00:00:00.000Z' },
  ]);
  try {
    const patch: any = buildSupabaseSyncState(
      { products: [ACTIVE, ARCHIVED], inventory: [], branches: [], categories: [], customers: [],
        transactions: [], cashSessions: [], returns: [], transfers: [], users: [], currencies: [],
        bankCards: [], bankTransactions: [], suppliers: [], supplierOrders: [], warranties: [],
        quotes: [], timeShifts: [], salarySettlements: [], inventoryAudits: [] },
      state,
    );
    const ids = (patch.products || []).map((p: any) => p.id);
    assert.ok(ids.includes('prod-nuevo'), 'la cola durable protege el alta local');
    assert.ok(!ids.includes('prod-bajo'), 'la protección de pendientes no reabre un borrado');
  } finally {
    queueModule.setOfflineQueueMemory([]);
  }
});
