import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * Regresiones del bug «después de un tiempo las ventas vuelven a 0 y solo
 * queda el salario»: la copia local de una venta no debe degradarse ni
 * desaparecer porque una lectura remota llegue vacía o parcial, y las
 * descargas de extras no pueden recortar filas en silencio.
 */

const { keepLocalTransactionFields } = await import('../../src/store/utils/replaceRemoteRecords');
const { buildSupabaseSyncState } = await import('../../src/store/utils/buildSupabaseSyncState');
const { loadReturnsWarrantiesQuotesTimePayroll } = await import(
  '../../src/services/supabaseSync/pull/loadOperationalExtras'
);
const { getSessionDiscrepancyInfo } = await import('../../src/modules/reports/utils/getSessionDiscrepancyInfo');
const { generatePayrollSheet } = await import('../../src/utils/excel/sheets/payrollSheet');
const { generateSessionsSheet } = await import('../../src/utils/excel/sheets/sessionsSheet');
const { generateDiscrepanciesSheet } = await import('../../src/utils/excel/sheets/discrepanciesSheet');

const RICH_TX = {
  id: 'sale-1',
  remoteId: 'sale-1',
  sessionId: 'sess-1',
  branchId: 'w1',
  userId: 'u1',
  cashierName: 'Ana',
  customerId: 'c1',
  date: '2026-10-15T09:00:00.000Z',
  subtotal: 500,
  tax: 0,
  discount: 0,
  total: 500,
  items: [
    {
      id: 'line-1',
      product: { id: 'p1', name: 'Camisa', price: 250 },
      quantity: 2,
      price: 250,
      total: 500,
    },
  ],
  payments: [{ method: 'cash', amount: 500, currencyCode: 'CUP' }],
  changePayments: [],
  changeGiven: 0,
  status: 'completed',
  notes: '',
  sellerEmployeeIds: ['u1'],
};

const DEGRADED_TX = {
  id: 'sale-1',
  remoteId: 'sale-1',
  date: '2026-10-15T09:00:00.000Z',
  total: 0,
  subtotal: 0,
  tax: 0,
  discount: 0,
  items: [],
  payments: [],
  changePayments: [],
  status: 'completed',
  notes: '',
};

test('keepLocalTransactionFields: un remoto empobrecido no borra total, líneas, pagos ni atribución', () => {
  const merged = keepLocalTransactionFields(DEGRADED_TX, RICH_TX) as any;
  assert.equal(merged.total, 500);
  assert.equal(merged.subtotal, 500);
  assert.equal(merged.sessionId, 'sess-1');
  assert.equal(merged.branchId, 'w1');
  assert.equal(merged.userId, 'u1');
  assert.equal(merged.customerId, 'c1');
  assert.equal(merged.cashierName, 'Ana');
  assert.equal(merged.items.length, 1);
  assert.equal(merged.items[0].product.name, 'Camisa');
  assert.equal(merged.payments.length, 1);
  assert.deepEqual(merged.sellerEmployeeIds, ['u1']);
  assert.equal(merged.date, '2026-10-15T09:00:00.000Z');
});

test('keepLocalTransactionFields: el remoto manda cuando trae datos válidos', () => {
  const remote = {
    ...DEGRADED_TX,
    total: 750,
    items: [{ id: 'line-9', product: { id: 'p2', name: 'Pantalón' }, quantity: 3, price: 250, total: 750 }],
  };
  const merged = keepLocalTransactionFields(remote, RICH_TX) as any;
  assert.equal(merged.total, 750);
  assert.equal(merged.items[0].product.name, 'Pantalón');
  assert.equal(merged.sessionId, 'sess-1', 'un campo ausente en el remoto conserva el local');
});

test('buildSupabaseSyncState: conserva ventas locales ausentes del remoto y no degrada las presentes', () => {
  const localOnlyTx = { ...RICH_TX, id: 'sale-local', remoteId: 'sale-local' };
  const deletedLocalTx = { ...RICH_TX, id: 'sale-deleted', remoteId: 'sale-deleted', deletedAt: '2026-10-16T00:00:00.000Z' };
  const state: any = {
    transactions: [RICH_TX, localOnlyTx, deletedLocalTx],
    cashSessions: [],
    branches: [{ id: 'w1', name: 'Sucursal' }],
    currentBranchId: 'w1',
    products: [],
    categories: [],
    users: [],
    customers: [],
    currencies: [],
    inventory: [],
    bankCards: [],
    bankTransactions: [],
    suppliers: [],
    supplierOrders: [],
    returns: [],
    warranties: [],
    quotes: [],
    timeShifts: [],
    salarySettlements: [],
    transfers: [],
    lastTurnNumber: 0,
  };
  const data = {
    branches: [{ id: 'w1', name: 'Sucursal' }],
    transactions: [DEGRADED_TX, { ...DEGRADED_TX, id: 'sale-deleted', remoteId: 'sale-deleted', total: 999 }],
    cashSessions: [],
    customers: [],
    returns: [],
    inventory: [],
    products: [],
    categories: [],
    users: [],
    bankCards: [],
    bankTransactions: [],
    suppliers: [],
    supplierOrders: [],
    currencies: [],
    transfers: [],
    warranties: [],
    quotes: [],
    timeShifts: [],
    salarySettlements: [],
  };

  const next = buildSupabaseSyncState(data, state) as any;
  const byId = new Map<string, any>(next.transactions.map((tx: any) => [String(tx.id), tx]));
  assert.equal(byId.get('sale-local')?.total, 500, 'una venta local ausente del remoto no se purga');
  assert.equal(byId.get('sale-1')?.total, 500, 'la copia local rica no se degrada con el remoto en 0');
  assert.equal(byId.get('sale-1')?.sessionId, 'sess-1');
  assert.equal(byId.get('sale-deleted')?.deletedAt, '2026-10-16T00:00:00.000Z', 'una lápida local resiste al remoto');
  assert.equal(byId.get('sale-deleted')?.total, 500, 'la lápida conserva la copia local');
});

test('extras: la paginación por lotes no recorta devoluciones, cotizaciones ni auditorías', async () => {
  const calls: Array<{ table: string; from: number; to: number }> = [];
  const tables: Record<string, any[]> = {
    sales_returns: [1, 2, 3].map(n => ({ id: 'r' + n, company_id: 'c1', sale_id: 's' + n, created_at: `2026-10-1${n}T00:00:00.000Z`, status: 'completed', return_type: 'refund', reason: 'motivo' })),
    sales_return_items: [1, 2, 3].map(n => ({ id: 'ri' + n, return_id: 'r' + n, product_id: 'p1', quantity: 1 })),
    warranties: [{ id: 'w1', company_id: 'c1', created_at: '2026-10-11T00:00:00.000Z', starts_at: '2026-10-11T00:00:00.000Z', expires_at: '2026-12-11T00:00:00.000Z', status: 'active' }],
    quotes: [1, 2, 3].map(n => ({ id: 'q' + n, company_id: 'c1', created_at: `2026-10-1${n}T00:00:00.000Z`, total: 100 * n, status: 'pending' })),
    quote_items: [1, 2, 3].map(n => ({ id: 'qi' + n, quote_id: 'q' + n, product_id: 'p1', quantity: 1, unit_price: 100, line_total: 100 })),
    employee_time_shifts: [],
    payroll_runs: [],
    payroll_items: [],
    inventory_audits: [1, 2, 3].map(n => ({ id: 'a' + n, company_id: 'c1', created_at: `2026-10-1${n}T00:00:00.000Z`, status: 'approved', mode: 'physical' })),
    inventory_audit_items: [],
  };

  const client = {
    from(table: string) {
      const state: any = { filters: [], orders: [], range: null };
      const builder: any = {
        select() { return builder; },
        eq(col: string, val: any) { state.filters.push((row: any) => String(row?.[col] ?? '') === String(val)); return builder; },
        gte(col: string, val: any) { state.filters.push((row: any) => String(row?.[col] ?? '') >= String(val)); return builder; },
        in(col: string, values: any[]) { const set = new Set((values || []).map(String)); state.filters.push((row: any) => set.has(String(row?.[col] ?? ''))); return builder; },
        order(col: string, opts?: { ascending?: boolean }) { state.orders.push([col, opts?.ascending !== false]); return builder; },
        range(from: number, to: number) { state.range = [Number(from), Number(to)]; return builder; },
        then(onFulfilled: any, onRejected: any) {
          let rows = (tables[table] || []).filter((row: any) => state.filters.every((f: any) => f(row)));
          rows = rows.slice().sort((a: any, b: any) => {
            for (const [col, asc] of state.orders) {
              const left = String(a?.[col] ?? '');
              const right = String(b?.[col] ?? '');
              if (left === right) continue;
              return (left < right ? -1 : 1) * (asc ? 1 : -1);
            }
            return 0;
          });
          if (state.range) {
            calls.push({ table, from: state.range[0], to: state.range[1] });
            rows = rows.slice(state.range[0], state.range[1] + 1);
          }
          return Promise.resolve({ data: rows, error: null }).then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
  };

  const result = await loadReturnsWarrantiesQuotesTimePayroll({
    client,
    tenant: { companyId: 'c1' },
    limit: 2,
    refs: {
      productNames: new Map([['p1', 'Camisa']]),
      customerNames: new Map(),
      employeeNames: new Map(),
    },
  });

  assert.equal(result.returns.length, 3, 'las 3 devoluciones superan el tope de 2 por lote');
  assert.equal(result.quotes.length, 3, 'las 3 cotizaciones superan el tope de 2 por lote');
  assert.equal(result.audits.length, 3, 'las 3 auditorías superan el tope de 2 por lote');
  assert.ok(calls.some(c => c.table === 'sales_returns' && c.from === 2), 'se pidió la segunda página de devoluciones');
  assert.ok(calls.some(c => c.table === 'quotes' && c.from === 2), 'se pidió la segunda página de cotizaciones');
});

test('getSessionDiscrepancyInfo: un 0 de la nube en discrepancyDeductionApplied no tapa la deducción de la liquidación', () => {
  const currencies = [{ code: 'CUP', name: 'Peso cubano', symbol: 'CUP', rateToBase: 1, isBase: true }] as any;
  const baseCurrency = currencies[0];
  const session: any = {
    id: 'sess-1',
    branchId: 'w1',
    openedAt: '2026-10-15T08:00:00.000Z',
    closedAt: '2026-10-15T20:00:00.000Z',
    openingBalance: 1000,
    status: 'closed',
    userId: 'u1',
    movements: [],
    closingBalances: [{ currencyCode: 'CUP', method: 'cash', amount: 900, exchangeRate: 1 }],
    discrepancyDeductionApplied: 0,
  };
  const settlements: any = [{ id: 'st-1', sessionId: 'sess-1', discrepancyDeduction: 100, baseSalary: 500, commissions: 0, total: 400, userName: 'Ana', userId: 'u1', date: '2026-10-15T20:00:00.000Z', status: 'pending' }];

  const info = getSessionDiscrepancyInfo(session, {
    currencies,
    salarySettlements: settlements,
    baseCurrency,
    transactions: [],
    products: [],
  });

  assert.ok(info, 'el faltante de 100 produce información de descuadre');
  assert.equal(info!.deductionAmount, 100, 'la deducción real de la liquidación no se pierde por el 0 remoto');
  assert.equal(info!.deducted, true);

  // También en la rama con discrepancyDetails ya persistidos.
  const withDetails: any = {
    ...session,
    discrepancyDetails: [{ currencyCode: 'CUP', method: 'cash', expected: 1000, actual: 900, difference: -100 }],
  };
  const info2 = getSessionDiscrepancyInfo(withDetails, {
    currencies,
    salarySettlements: settlements,
    baseCurrency,
    transactions: [],
    products: [],
  });
  assert.equal(info2!.deductionAmount, 100);
});

test('Excel: nómina, cajas y discrepancias usan allTransactions aunque la pestaña esté filtrada', () => {
  const baseCurrency = { code: 'CUP', name: 'Peso cubano', symbol: 'CUP', rateToBase: 1, isBase: true } as any;
  const session: any = {
    id: 'sess-1',
    branchId: 'w1',
    openedAt: '2026-10-15T08:00:00.000Z',
    closedAt: '2026-10-15T20:00:00.000Z',
    closingDate: '2026-10-15T20:00:00.000Z',
    openingBalance: 1000,
    expectedBalance: 1500,
    status: 'closed',
    userId: 'u1',
    workerName: 'Ana',
    movements: [],
    closingBalances: [{ currencyCode: 'CUP', method: 'cash', amount: 1500, exchangeRate: 1 }],
    discrepancyDetails: [],
    hasDiscrepancy: false,
  };
  const tx: any = {
    id: 'sale-1',
    sessionId: 'sess-1',
    branchId: 'w1',
    userId: 'u1',
    date: '2026-10-15T09:00:00.000Z',
    status: 'completed',
    notes: '',
    total: 500,
    items: [{ id: 'l1', product: { id: 'p1', name: 'Camisa', price: 250 }, quantity: 2, price: 250, total: 500 }],
    payments: [{ method: 'cash', amount: 500, currencyCode: 'CUP' }],
  };
  const data: any = {
    transactions: [], // la pestaña filtrada dejó fuera la venta
    allTransactions: [tx],
    cashSessions: [session],
    allSessions: [session],
    salarySettlements: [],
    products: [{ id: 'p1', name: 'Camisa', price: 250 }],
    categories: [],
    currencies: [baseCurrency],
    branches: [{ id: 'w1', name: 'Sucursal' }],
    users: [{ id: 'u1', name: 'Ana', baseSalary: 100 }],
    customers: [],
    bankTransactions: [],
    bankCards: [],
    baseCurrency,
    companyCompensation: { mode: 'sales_percent', percentRate: 10 },
  };

  const payrollRows = generatePayrollSheet(data);
  assert.equal(payrollRows.length, 2, 'cabecera + 1 turno');
  assert.equal(payrollRows[1][2], 'Ana');
  assert.equal(payrollRows[1][5], 500, 'Venta Total Lograda usa allTransactions');
  assert.equal(payrollRows[1][7], 50, 'comisión 10% de 500');
  assert.equal(payrollRows[1][0], 1, 'la etiqueta del turno es el ordinal, no un UUID');

  const sessionsRows = generateSessionsSheet(data);
  assert.equal(sessionsRows.length, 2);
  assert.equal(sessionsRows[1][6], 500, 'Ventas del Turno usa allTransactions');
  assert.equal(sessionsRows[1][0], 1);

  const discrepancyRows = generateDiscrepanciesSheet(data);
  // Con `transactions` filtrado (vacío), el esperado sería 1000 contra 1500
  // declarados e inventaría un sobrante falso; con allTransactions el turno
  // cuadra exacto y no genera fila de descuadre.
  assert.equal(discrepancyRows.length, 1, 'el turno cuadrado no inventa un sobrante por usar ventas filtradas');
});
