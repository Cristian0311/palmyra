import assert from 'node:assert/strict';
import test from 'node:test';

import {
  calculatePerfectSessionBalances,
  getCompletedTransactionsForSession,
  normalizeSessionIdValue,
  resolveLegacyTransactionOwner,
} from '../../src/modules/reports/utils/reportSessionCalculations';

// Los turnos y los tickets se comparan por instantes absolutos; se fija la
// zona horaria del equipo para que el día de negocio (La Habana) sea previsible
// igual que en `report-business-date.test.ts`.
process.env.TZ = 'America/Havana';

type TxSeed = {
  id: string;
  branchId: string;
  date: string;
  total?: number;
  sessionId?: string;
  businessDate?: string;
  status?: string;
  notes?: string;
  deletedAt?: string;
};

function tx(seed: TxSeed): any {
  const total = seed.total ?? 100;
  return {
    id: seed.id,
    branchId: seed.branchId,
    userId: 'u1',
    date: seed.date,
    total,
    items: [],
    payments: [{ currencyCode: 'CUP', method: 'cash', amount: total, exchangeRate: 1 }],
    status: seed.status ?? 'completed',
    ...(seed.sessionId !== undefined ? { sessionId: seed.sessionId } : {}),
    ...(seed.businessDate !== undefined ? { businessDate: seed.businessDate } : {}),
    ...(seed.notes !== undefined ? { notes: seed.notes } : {}),
    ...(seed.deletedAt !== undefined ? { deletedAt: seed.deletedAt } : {}),
  };
}

type SessionSeed = {
  id: string;
  branchId?: string;
  openedAt?: string;
  closedAt?: string;
  closingDate?: string;
  status?: string;
  openingBalance?: number;
  deletedAt?: string;
};

function session(seed: SessionSeed): any {
  return {
    id: seed.id,
    branchId: seed.branchId ?? 'w1',
    userId: 'caja-1',
    openedAt: seed.openedAt ?? '2026-10-15T10:00:00.000Z',
    ...(seed.closedAt !== undefined ? { closedAt: seed.closedAt } : {}),
    ...(seed.closingDate !== undefined ? { closingDate: seed.closingDate } : {}),
    status: seed.status ?? 'closed',
    openingBalance: seed.openingBalance ?? 10,
    movements: [],
    ...(seed.deletedAt !== undefined ? { deletedAt: seed.deletedAt } : {}),
  };
}

const CURRENCIES = [{ code: 'CUP', rateToBase: 1, name: 'CUP', symbol: '$', isBase: true }] as any;

// --- 1. session_id manda SIEMPRE -------------------------------------------

test('un ticket con session_id pertenece a su turno aunque su fecha caiga fuera de la ventana (cascades históricos)', () => {
  const x = session({ id: 'X', openedAt: '2026-10-15T10:00:00.000Z', closedAt: '2026-10-15T12:00:00.000Z' });
  const y = session({ id: 'Y', openedAt: '2026-10-15T14:00:00.000Z', closedAt: '2026-10-15T20:00:00.000Z' });
  // Estancado a X por el antiguo «Editar fecha», pero su created_at quedó dentro de Y.
  const linkedToX = tx({ id: 'linked-x', branchId: 'w1', date: '2026-10-15T15:00:00.000Z', sessionId: 'X' });

  assert.deepEqual(getCompletedTransactionsForSession(x, [linkedToX]).map(t => t.id), ['linked-x']);
  assert.deepEqual(getCompletedTransactionsForSession(y, [linkedToX]).map(t => t.id), []);
  // Con la lista completa de turnos tampoco se rejudica por fecha.
  assert.deepEqual(getCompletedTransactionsForSession(x, [linkedToX], [x, y]).map(t => t.id), ['linked-x']);
  assert.deepEqual(getCompletedTransactionsForSession(y, [linkedToX], [x, y]).map(t => t.id), []);
});

test('session_ids en blanco o literales null/undefined se tratan como ticket heredado', () => {
  assert.equal(normalizeSessionIdValue(''), '');
  assert.equal(normalizeSessionIdValue('   '), '');
  assert.equal(normalizeSessionIdValue('null'), '');
  assert.equal(normalizeSessionIdValue(undefined), '');
  assert.equal(normalizeSessionIdValue(' s-1 '), 's-1');

  const x = session({ id: 'X', openedAt: '2026-10-15T10:00:00.000Z', closedAt: '2026-10-15T12:00:00.000Z' });
  for (const blank of ['', '  ', 'null', 'undefined']) {
    const legacy = tx({ id: `legacy-${blank}`, branchId: 'w1', date: '2026-10-15T11:00:00.000Z', sessionId: blank });
    assert.deepEqual(getCompletedTransactionsForSession(x, [legacy]).map(t => t.id), [`legacy-${blank}`]);
  }
});

// --- 2. Ventana endurecida para tickets heredados ---------------------------

test('turno cerrado sin instante de cierre no pide prestados tickets heredados', () => {
  const stale = session({ id: 'STALE', openedAt: '2026-10-15T10:00:00.000Z', status: 'closed' });
  const legacy = tx({ id: 'orphan-after', branchId: 'w1', date: '2026-10-20T09:00:00.000Z' });
  const bound = tx({ id: 'bound', branchId: 'w1', date: '2026-10-20T09:00:00.000Z', sessionId: 'STALE' });
  assert.deepEqual(getCompletedTransactionsForSession(stale, [legacy]).map(t => t.id), []);
  assert.deepEqual(getCompletedTransactionsForSession(stale, [bound]).map(t => t.id), ['bound'],
    'la atribución por session_id sigue viva aunque falte closedAt');
});

test('turno cerrado cuyo closedAt no sincronizó puede cerrar por closingDate', () => {
  const x = session({
    id: 'X', openedAt: '2026-10-15T10:00:00.000Z', closingDate: '2026-10-15T12:00:00.000Z', status: 'closed',
  });
  const inside = tx({ id: 'inside', branchId: 'w1', date: '2026-10-15T11:00:00.000Z' });
  const outside = tx({ id: 'outside', branchId: 'w1', date: '2026-10-16T11:00:00.000Z' });
  assert.deepEqual(getCompletedTransactionsForSession(x, [inside, outside]).map(t => t.id), ['inside']);
});

test('turno abierto sigue imputándose los tickets heredados desde su apertura', () => {
  const live = session({ id: 'LIVE', openedAt: '2026-10-15T10:00:00.000Z', status: 'open' });
  const legacy = tx({ id: 'legacy-live', branchId: 'w1', date: '2026-10-15T18:00:00.000Z' });
  const before = tx({ id: 'before-open', branchId: 'w1', date: '2026-10-15T09:00:00.000Z' });
  assert.deepEqual(getCompletedTransactionsForSession(live, [legacy, before]).map(t => t.id), ['legacy-live']);
});

test('turnos anulados (cancelled/voided) nunca heredan tickets por ventana', () => {
  const cancelled = session({ id: 'C', openedAt: '2026-10-15T10:00:00.000Z', closedAt: '2026-10-15T12:00:00.000Z', status: 'cancelled' });
  const voided = session({ id: 'V', openedAt: '2026-10-15T10:00:00.000Z', closedAt: '2026-10-15T12:00:00.000Z', status: 'voided' });
  const legacy = tx({ id: 'legacy', branchId: 'w1', date: '2026-10-15T11:00:00.000Z' });
  assert.deepEqual(getCompletedTransactionsForSession(cancelled, [legacy]).map(t => t.id), []);
  assert.deepEqual(getCompletedTransactionsForSession(voided, [legacy]).map(t => t.id), []);
  assert.deepEqual(resolveLegacyTransactionOwner(legacy, [cancelled, voided]), null);
});

test('apertura inválida o ausente desactiva la imputación heredada sin borrar los tickets asignados', () => {
  const broken = session({ id: 'B', openedAt: '', closedAt: '2026-10-15T12:00:00.000Z' });
  const legacy = tx({ id: 'legacy', branchId: 'w1', date: '2026-10-15T11:00:00.000Z' });
  const bound = tx({ id: 'bound', branchId: 'w1', date: '2026-10-15T11:00:00.000Z', sessionId: 'B' });
  assert.deepEqual(getCompletedTransactionsForSession(broken, [legacy, bound]).map(t => t.id), ['bound']);
});

// --- 3. Dueño exclusivo y determinista --------------------------------------

test('dos turnos solapados del mismo almacén: el ticket heredado aparece en UN solo turno', () => {
  const x = session({ id: 'X', openedAt: '2026-10-15T08:00:00.000Z', closedAt: '2026-10-15T16:00:00.000Z' });
  const y = session({ id: 'Y', openedAt: '2026-10-15T14:00:00.000Z', closedAt: '2026-10-15T20:00:00.000Z' });
  const orphan = tx({ id: 'orphan', branchId: 'w1', date: '2026-10-15T15:00:00.000Z' });

  // Sin la lista de turnos el comportamiento por ventana se conserva (cada
  // turno muestra lo que contiene su ventana); con la lista, la atribución es
  // exclusiva: gana el turno abierto más recientemente (Y).
  assert.equal(getCompletedTransactionsForSession(x, [orphan], [x, y]).length, 0);
  assert.deepEqual(getCompletedTransactionsForSession(y, [orphan], [x, y]).map(t => t.id), ['orphan']);
  assert.equal(resolveLegacyTransactionOwner(orphan, [x, y])?.id, 'Y');
});

test('el dueño heredado no depende del orden de llegada de los arrays (inmune al refresco del bootstrap)', () => {
  const x = session({ id: 'X', openedAt: '2026-10-15T08:00:00.000Z', closedAt: '2026-10-15T16:00:00.000Z' });
  const y = session({ id: 'Y', openedAt: '2026-10-15T14:00:00.000Z', closedAt: '2026-10-15T20:00:00.000Z' });
  const z = session({ id: 'Z', openedAt: '2026-10-15T15:30:00.000Z', closedAt: '2026-10-15T19:00:00.000Z' });
  const orphan = tx({ id: 'orphan', branchId: 'w1', date: '2026-10-15T15:00:00.000Z' });

  const orders = [[x, y, z], [z, y, x], [y, z, x], [x, z, y]];
  for (const order of orders) {
    assert.equal(resolveLegacyTransactionOwner(orphan, order)?.id, 'Y', `orden ${order.map(s => s.id).join('/')}`);
    assert.deepEqual(getCompletedTransactionsForSession(y, [orphan], order).map(t => t.id), ['orphan']);
    assert.deepEqual(getCompletedTransactionsForSession(x, [orphan], order).map(t => t.id), []);
    assert.deepEqual(getCompletedTransactionsForSession(z, [orphan], order).map(t => t.id), []);
  }
});

test('turno de otro almacén no hereda aunque su ventana contenga el ticket', () => {
  const x = session({ id: 'X', branchId: 'w2', openedAt: '2026-10-15T08:00:00.000Z', closedAt: '2026-10-15T16:00:00.000Z' });
  const orphan = tx({ id: 'orphan', branchId: 'w1', date: '2026-10-15T11:00:00.000Z' });
  assert.deepEqual(getCompletedTransactionsForSession(x, [orphan]).map(t => t.id), []);
  assert.deepEqual(getCompletedTransactionsForSession(x, [orphan], [x]).map(t => t.id), []);
});

test('guarda de día de negocio: un ticket estampado en otro día no entra en la ventana que solapa su instante desplazado', () => {
  const x = session({ id: 'X', openedAt: '2026-10-15T10:00:00.000Z', closedAt: '2026-10-15T12:00:00.000Z' });
  // El cascade de «Editar fecha» corrió created_at al 15 mientras la venta
  // declaraba su día real: el 12.
  const displaced = tx({ id: 'displaced', branchId: 'w1', date: '2026-10-15T11:00:00.000Z', businessDate: '2026-10-12' });
  const sameDay = tx({ id: 'same-day', branchId: 'w1', date: '2026-10-15T11:00:00.000Z', businessDate: '2026-10-15' });
  assert.deepEqual(getCompletedTransactionsForSession(x, [displaced, sameDay]).map(t => t.id), ['same-day']);
  assert.deepEqual(getCompletedTransactionsForSession(x, [displaced, sameDay], [x]).map(t => t.id), ['same-day']);
});

test('turnos borrados de la caché no pueden ser dueño heredado', () => {
  const tomb = session({ id: 'TOMB', openedAt: '2026-10-15T14:00:00.000Z', closedAt: '2026-10-15T20:00:00.000Z', deletedAt: '2026-10-16T00:00:00.000Z' });
  const alive = session({ id: 'ALIVE', openedAt: '2026-10-15T08:00:00.000Z', closedAt: '2026-10-15T16:00:00.000Z' });
  const orphan = tx({ id: 'orphan', branchId: 'w1', date: '2026-10-15T15:00:00.000Z' });
  assert.equal(resolveLegacyTransactionOwner(orphan, [tomb, alive])?.id, 'ALIVE');
});

test('un turno sintético recovered (oculto en Reportes) nunca roba tickets heredados de un turno real', () => {
  // Turno real con ventana amplia; sus tickets heredados no traen session_id.
  const real = session({ id: 'REAL', openedAt: '2026-10-15T08:00:00.000Z', closedAt: '2026-10-15T20:00:00.000Z' });
  // Turno sintético que Reportes crea para alojar huérfanos: se abre más tarde
  // (el orden descendente por apertura lo pondría primero) y su ventana
  // [primer ticket, último ticket] cubre el ticket heredado del turno real.
  const recovered = {
    ...session({ id: 'recovered-w1-abc', openedAt: '2026-10-15T15:00:00.000Z', closedAt: '2026-10-15T16:00:00.000Z' }),
    recovered: true,
  };
  const legacy = tx({ id: 'legacy-1', branchId: 'w1', date: '2026-10-15T15:30:00.000Z', total: 250 });

  assert.equal(resolveLegacyTransactionOwner(legacy, [real, recovered])?.id, 'REAL');
  assert.deepEqual(getCompletedTransactionsForSession(real, [legacy], [real, recovered]).map(t => t.id), ['legacy-1']);
  assert.deepEqual(getCompletedTransactionsForSession(recovered, [legacy], [real, recovered]).map(t => t.id), []);
});

// --- 4. Filtros de venta vendible y balance ---------------------------------
test('refunded, deleted y AJUSTE_* nunca se imputan al turno por ningún camino', () => {
  const x = session({ id: 'X', openedAt: '2026-10-15T10:00:00.000Z', closedAt: '2026-10-15T12:00:00.000Z' });
  const noisy = [
    tx({ id: 'refunded', branchId: 'w1', date: '2026-10-15T11:00:00.000Z', sessionId: 'X', status: 'refunded' }),
    tx({ id: 'gone', branchId: 'w1', date: '2026-10-15T11:00:00.000Z', sessionId: 'X', deletedAt: '2026-10-15T11:30:00.000Z' }),
    tx({ id: 'ajuste', branchId: 'w1', date: '2026-10-15T11:00:00.000Z', sessionId: 'X', notes: 'AJUSTE_STOCK' }),
    tx({ id: 'legacy-refunded', branchId: 'w1', date: '2026-10-15T11:00:00.000Z', status: 'refunded' }),
  ];
  assert.deepEqual(getCompletedTransactionsForSession(x, noisy).map(t => t.id), []);
  assert.deepEqual(getCompletedTransactionsForSession(x, noisy, [x]).map(t => t.id), []);
});

test('el esperado de Cuadre Perfecto usa la misma atribución exclusiva', () => {
  const x = session({ id: 'X', openedAt: '2026-10-15T08:00:00.000Z', closedAt: '2026-10-15T16:00:00.000Z', openingBalance: 10 });
  const y = session({ id: 'Y', openedAt: '2026-10-15T14:00:00.000Z', closedAt: '2026-10-15T20:00:00.000Z', openingBalance: 20 });
  const orphan = tx({ id: 'orphan', branchId: 'w1', date: '2026-10-15T15:00:00.000Z', total: 100 });
  const deps = { baseCurrencyCode: 'CUP', currencies: CURRENCIES, transactions: [orphan] };

  const xWithout = calculatePerfectSessionBalances(x, deps);
  const yWithout = calculatePerfectSessionBalances(y, deps);
  // Sin lista de turnos, ambos ventana incluyen el huérfano (comportamiento
  // heredado que se conserva para los call-sites antiguos).
  assert.equal(xWithout.find(r => r.method === 'cash')?.amount, 110);
  assert.equal(yWithout.find(r => r.method === 'cash')?.amount, 120);

  // Con la lista, el ticket solo sumará en Y (dueño determinista).
  const xStrict = calculatePerfectSessionBalances(x, { ...deps, allSessions: [x, y] });
  const yStrict = calculatePerfectSessionBalances(y, { ...deps, allSessions: [x, y] });
  assert.equal(xStrict.find(r => r.method === 'cash')?.amount, 10);
  assert.equal(yStrict.find(r => r.method === 'cash')?.amount, 120);
});
