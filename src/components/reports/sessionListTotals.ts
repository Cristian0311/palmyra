import type { CashRegisterSession, Transaction } from '../../types';
import { getCompletedTransactionsForSession } from '../../modules/reports/utils/reportSessionCalculations';

/**
 * Totales de la fila de un turno en el listado «Por Turnos».
 *
 * Deben ser EXACTAMENTE los mismos números que pinta el detalle del turno
 * (`summarizeReportSales` sobre `getCompletedTransactionsForSession`) y el
 * ticket impreso: solo tickets completados, sin borrar y sin `AJUSTE_`, con la
 * ventana heredada para tickets sin sessionId. Cualquier otro criterio (p. ej.
 * sumar todos los estados, o usar la lista ya filtrada por fecha/vendedor)
 * producía el reclamo «el total del reporte no concuerda con lo que muestra
 * dentro».
 *
 * `allSessions` es la lista conciliada COMPLETA (no la filtrada en pantalla):
 * con ella, un ticket heredado sin `sessionId` se imputa a un solo turno —su
 * dueño determinista— aunque dos turnos solapados cubran la misma hora. Sin
 * esa lista, cada turno revendicaba el ticket y el mismo producto aparecía en
 * dos turnos distintos.
 */
export function sessionListTotals(
  session: CashRegisterSession,
  allTransactions: Transaction[],
  allSessions?: readonly CashRegisterSession[],
): { sales: Transaction[]; total: number; units: number } {
  const sales = getCompletedTransactionsForSession(session, allTransactions, allSessions);
  let total = 0;
  let units = 0;
  for (const tx of sales) {
    // Mismo recorte que `summarizeReportSales`: solo importes positivos reales.
    total += Math.max(0, Number(tx.total) || 0);
    for (const item of tx.items || []) units += Number(item.quantity) || 0;
  }
  return { sales, total, units };
}
