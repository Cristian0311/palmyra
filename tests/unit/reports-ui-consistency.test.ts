import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { sessionListTotals } from '../../src/components/reports/sessionListTotals';
import { getCompletedTransactionsForSession } from '../../src/modules/reports/utils/reportSessionCalculations';
import { summarizeReportSales } from '../../src/modules/reports/utils/reportSalesSummary';
import {
  buildShiftReceiptLines,
  buildCashMovementReceiptLines,
} from '../../src/modules/reports/utils/reportReceiptLines';

/**
 * Invariantes de consistencia del área de Reportes (auditoría post-1.3.30):
 *
 * 1. El total de la fila de un turno en «Por Turnos» debe ser EXACTAMENTE la
 *    suma de los tickets que el detalle del turno lista (completados, sin
 *    borrar, sin AJUSTE_, importes negativos recortados a 0). Antes el listado
 *    sumaba todos los estados sobre la lista ya filtrada por fecha/vendedor,
 *    mientras el modal usaba la lista completa: «el total no concuerda con lo
 *    que muestra dentro».
 * 2. Las líneas impresas deben usar el total guardado de la línea (line_total),
 *    no precio×cantidad recalculado, y agrupar por producto+variante sin
 *    filtrar monedas/estados distintos a los de pantalla.
 * 3. Ningún tope silencioso de la UI puede eliminar filas de los cálculos, y
 *    el impresión debe fechar en hora cubana como la pantalla.
 */

const session = {
  id: 's1',
  branchId: 'w1',
  userId: 'u1',
  status: 'closed',
  openedAt: '2026-10-05T10:00:00.000Z',
  closedAt: '2026-10-05T18:00:00.000Z',
  closingDate: '2026-10-05T18:05:00.000Z',
  openingBalance: 0,
  closingBalances: [],
  movements: [],
} as any;

const txCompleted = {
  id: 't-completed',
  sessionId: 's1',
  branchId: 'w1',
  status: 'completed',
  date: '2026-10-05T11:00:00.000Z',
  total: 120,
  items: [{ product: 'p1', quantity: 2, price: 60, total: 120 }],
} as any;
const txRefunded = {
  id: 't-refunded',
  sessionId: 's1',
  branchId: 'w1',
  status: 'refunded',
  date: '2026-10-05T12:00:00.000Z',
  total: 999,
  items: [{ product: 'p1', quantity: 1, price: 999, total: 999 }],
} as any;
const txAjuste = {
  id: 't-ajuste',
  sessionId: 's1',
  branchId: 'w1',
  status: 'completed',
  notes: 'AJUSTE_INVENTARIO',
  date: '2026-10-05T13:00:00.000Z',
  total: 500,
  items: [],
} as any;
const txVoided = {
  id: 't-voided',
  sessionId: 's1',
  branchId: 'w1',
  status: 'completed',
  deletedAt: '2026-10-05T14:00:00.000Z',
  date: '2026-10-05T14:00:00.000Z',
  total: 700,
  items: [],
} as any;
const txNegative = {
  id: 't-negative',
  sessionId: 's1',
  branchId: 'w1',
  status: 'completed',
  date: '2026-10-05T15:00:00.000Z',
  total: -40,
  items: [],
} as any;
const txLegacy = {
  id: 't-legacy',
  branchId: 'w1',
  status: 'completed',
  date: '2026-10-05T16:00:00.000Z',
  total: 70,
  items: [{ product: 'p2', quantity: 1, price: 70 }], // sin total guardado -> fallback precio×cant
} as any;

const allTransactions = [
  txCompleted, txRefunded, txAjuste, txVoided, txNegative, txLegacy,
] as any[];

test('invariante: el total de la fila del listado es la suma de los tickets que lista el detalle', () => {
  const { sales, total, units } = sessionListTotals(session, allTransactions);
  const detailSales = getCompletedTransactionsForSession(session, allTransactions);

  // Mismo conjunto de tickets que pinta el detalle del turno.
  assert.deepEqual(
    sales.map(t => t.id).sort(),
    detailSales.map(t => t.id).sort(),
    'el listado y el detalle deben operar sobre el mismo set de tickets',
  );
  assert.deepEqual(
    new Set(sales.map(t => t.id)),
    new Set(['t-completed', 't-negative', 't-legacy']),
    'refunded, AJUSTE_ y anuladas (deletedAt) no pertenecen al turno reportable',
  );

  // Misma aritmética que `summarizeReportSales` (Math.max(0, total)).
  assert.equal(total, 120 + 0 + 70);
  assert.equal(total, summarizeReportSales(detailSales).total);
  assert.equal(units, 3);

  // Base vieja (todos los estados pegados al sessionId) daba otro número:
  // así es como se detecta que la prueba cubre el bug real.
  const naiveOldListTotal = allTransactions
    .filter(t => t.sessionId === 's1' && !t.deletedAt)
    .reduce((s, t) => s + (Number(t.total) || 0), 0);
  assert.notEqual(naiveOldListTotal, total, 'la base del listado no puede ser todos los estados');
});

test('invariante: el total no depende del filtro de fecha/vendedor aplicado a la lista visible', () => {
  // Simula el arreglo ya filtrado por el periodo (sin el ticket heredado de la
  // ventana): el total del turno no debe cambiar porque el helper se alimenta
  // de la lista COMPLETA (`allTransactions`), igual que el modal.
  const scoped = allTransactions.filter(t => t.id !== 't-legacy');
  const full = sessionListTotals(session, allTransactions);
  assert.ok(full.total > sessionListTotals(session, scoped).total);

  // El componente debe recibir la lista completa explícitamente.
  const source = readFileSync(
    fileURLToPath(new URL('../../src/components/reports/ReportsSalesTab.tsx', import.meta.url)),
    'utf8',
  );
  assert.match(source, /allTransactions:\s*Transaction\[\]/);
  assert.equal(
    (source.match(/sessionListTotals\(session, allTransactions, allSessions\)/g) || []).length,
    2,
    'ordenamiento y filas deben usar sessionListTotals sobre la lista completa y los turnos completos',
  );
  const reportsSource = readFileSync(
    fileURLToPath(new URL('../../src/pages/Reports.tsx', import.meta.url)),
    'utf8',
  );
  assert.match(reportsSource, /allTransactions=\{transactions\}/);
});

test('invariante: el ticket impreso usa el total guardado de la línea y no fusiona variantes', () => {
  const formatMoney = (amount: number, code = 'CUP') => `${code} ${amount.toFixed(2)}`;
  const format58mmLine = (label: string, value: string | number) => `${label} ${value}`;

  const t1 = {
    id: 't1', sessionId: 's1', branchId: 'w1', status: 'completed',
    date: '2026-10-05T11:00:00.000Z', total: 230,
    items: [
      // Descuento: precio 100 × 2 uds pero la venta guardó 150.
      { product: { id: 'p1', name: 'Perfume A' }, variantLabel: '50ml', price: 100, quantity: 2, total: 150 },
      { product: { id: 'p1', name: 'Perfume A' }, variantLabel: '100ml', price: 80, quantity: 1, total: 80 },
    ],
  } as any;
  const t2Refunded = {
    id: 't2', sessionId: 's1', branchId: 'w1', status: 'refunded',
    date: '2026-10-05T12:00:00.000Z', total: 999, items: [],
  } as any;
  const t3 = {
    id: 't3', sessionId: 's1', branchId: 'w1', status: 'completed',
    date: '2026-10-05T13:00:00.000Z', total: 10,
    items: [{ product: 'uuid-huerfano-999', price: 10, quantity: 1 }],
  } as any;

  const lines = buildShiftReceiptLines(session, {
    branchName: 'Central',
    sequentialTurn: 'Turno-1',
    workerName: 'Ana',
    transactions: [t1, t2Refunded, t3] as any,
    products: [],
    getProductName: (p: unknown) => (typeof p === 'string' ? p : 'Perfume A'),
    formatMoney,
    format58mmLine,
  });

  const printed = lines.join('\n');
  assert.ok(printed.includes('CUP 150.00'), 'línea con descuento: manda el total guardado, no 100×2=200');
  assert.ok(!printed.includes('CUP 200.00'), 'no debe recalcular precio×cantidad sobre líneas guardadas');
  assert.ok(printed.includes('Perfume A 50ml') && printed.includes('Perfume A 100ml'), 'variantes no se funden');
  assert.ok(printed.includes('1x Sin nombre'), 'el id huérfano no se imprime como nombre');
  assert.ok(!printed.includes('uuid-huerfano-999'), 'nunca imprimir el UUID crudo');
  assert.ok(printed.includes('TOTAL VENTAS: CUP 240.00'), 'total = solo tickets completados, como en pantalla');
  assert.ok(!printed.includes('999'), 'los reembolsados no entran al cierre impreso');
  assert.ok(!printed.includes('REVISAR DIFERENCIA'), 'detalle y total cuadran sobre la misma base');
});

test('invariante: la impresión fecha en hora cubana, no en la zona horaria del equipo', () => {
  const formatMoney = (amount: number, code = 'CUP') => `${code} ${amount.toFixed(2)}`;
  const format58mmLine = (label: string, value: string | number) => `${label} ${value}`;
  // 05/10 02:30Z = 04/10 22:30 en La Habana (CDT, UTC-4): el cierre debe
  // mostrarse el día 04, como lo agrupa la pantalla por businessDate.
  const closedLate = { ...session, closingDate: '2026-10-05T02:30:00.000Z' } as any;

  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Havana', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date('2026-10-05T02:30:00.000Z'));
  const get = (type: string) => parts.find(p => p.type === type)!.value;

  const lines = buildShiftReceiptLines(closedLate, {
    branchName: 'Central', sequentialTurn: '1', workerName: 'Ana',
    transactions: [], products: [],
    getProductName: () => 'X', formatMoney, format58mmLine,
  });
  const fecha = lines.find(l => l.startsWith('FECHA:')) || '';
  const hora = lines.find(l => l.startsWith('HORA:')) || '';
  assert.ok(fecha.includes(get('day')) && fecha.includes(get('month')) && fecha.includes(get('year')), `FECHA debe ser el día habanero (${get('day')}/${get('month')}/${get('year')}): ${fecha}`);
  assert.ok(!fecha.includes('/05/2026'), 'no imprimir el día UTC');
  assert.ok(hora.includes(`${get('hour')}:${get('minute')}`), `HORA debe ser habanera: ${hora}`);

  const movementLines = buildCashMovementReceiptLines(
    {
      id: 'm1', turnLabel: '1', branchName: 'Central', workerName: 'Ana',
      type: 'expense', amount: 50, currencyCode: 'CUP', description: 'Pago',
      date: '2026-10-05T02:30:00.000Z',
    } as any,
    { formatMoney, format58mmLine },
  );
  const mvFecha = movementLines.find(l => l.startsWith('FECHA:')) || '';
  assert.ok(mvFecha.includes(get('day')) && mvFecha.includes(get('year')), `vale de movimiento en hora cubana: ${mvFecha}`);
});

test('invariante: sin topes silenciosos que cambien cálculos en el panel', () => {
  const analyticsSource = readFileSync(
    fileURLToPath(new URL('../../src/hooks/useReportsAnalytics.ts', import.meta.url)),
    'utf8',
  );
  assert.ok(!analyticsSource.includes('slice(0, 5)'), 'la gráfica por categoría no puede recortar a 5 en silencio');
  assert.match(analyticsSource, /Number\.isFinite\(storedTotal\)/, 'cada línea usa su total guardado antes que precio×cantidad');

  const salesTabSource = readFileSync(
    fileURLToPath(new URL('../../src/components/reports/ReportsSalesTab.tsx', import.meta.url)),
    'utf8',
  );
  assert.ok(!salesTabSource.includes(' prods'), 'la columna cuenta unidades, no productos distintos');
  assert.ok(salesTabSource.includes('ventas / facturas registradas') && salesTabSource.includes('(ocultos aparte)'),
    'la cabecera distingue el filtro aplicado del total registrado');
});

test('invariante: el detalle del turno no omite monedas ni tickets ocultos sin decirlo', () => {
  const modalSource = readFileSync(
    fileURLToPath(new URL('../../src/components/reports/ReportsSessionDetailModal.tsx', import.meta.url)),
    'utf8',
  );
  assert.ok(modalSource.includes('codes.add(payment.currencyCode)') && modalSource.includes('codes.add(change.currencyCode)'),
    'la mezcla de pagos itera las monedas realmente presentes, no solo las activas');
  assert.ok(modalSource.includes('Oculto') && modalSource.includes('hiddenTxIds'),
    'los tickets ocultos deben marcarse porque sí suman al total');
  assert.ok(modalSource.includes('no coincide con el total guardado'),
    'si Σ líneas ≠ Σ totales de tickets debe avisarse, no mostrarse mudo');
  assert.ok(modalSource.includes('Producto sin nombre en el catálogo'),
    'un id sin catálogo no puede pintarse como si fuera otro producto');
});

test('invariante: imprimir/pintar resuelve el turno contra la lista reconciliada', () => {
  const reportsSource = readFileSync(
    fileURLToPath(new URL('../../src/pages/Reports.tsx', import.meta.url)),
    'utf8',
  );
  assert.ok(reportsSource.includes('cashSessions: reconciledSessions'),
    'el área de impresión debe ver los turnos recuperados, si no el cierre sale en blanco');
  assert.match(reportsSource, /printSessionId \? \(sessionById\.get\(printSessionId\)/,
    'la fila de impresión se resuelve contra reconciledSessions');

  const detailSource = readFileSync(
    fileURLToPath(new URL('../../src/components/reports/ReportsTransactionDetailModal.tsx', import.meta.url)),
    'utf8',
  );
  assert.ok(detailSource.includes('Sin nombre'), 'el detalle del ticket no filtra el UUID crudo como nombre');
});
