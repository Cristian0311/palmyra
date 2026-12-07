import { useMemo } from "react";
import { AlertTriangle, Clock, Eye, EyeOff, Package, Printer, Trash2, X } from "lucide-react";
import { cn } from "../../lib/utils";
import type { CashRegisterSession, Currency, Transaction } from "../../types";
import { CashMovementTicket } from "../cash/CashMovementTicket";
import { ticketDisplay } from "../../lib/documentCodes";
import {
  getCompletedTransactionsForSession,
} from "../../modules/reports/utils/reportSessionCalculations";
import { getSessionStatusLabel } from "../../modules/reports/utils/sessionTurnLabels";
import { saleBusinessDateYMD } from "../../modules/reports/utils/reportDateFilter";
import { formatBusinessDateLabel } from "../../utils/dateUtils";
import { summarizeReportSales } from "../../modules/reports/utils/reportSalesSummary";

type DiscrepancyInfo = {
  isForcedClose: boolean;
  totalShortageBase: number;
  totalOverageBase: number;
  auditStatus?: 'pending_review' | 'reviewed' | 'resolved';
} | null;

type Props = {
  session: CashRegisterSession;
  /** Turnos conciliados completos: hacen exclusiva la imputación de tickets heredados. */
  allSessions?: readonly CashRegisterSession[];
  transactions: Transaction[];
  currencies: Currency[];
  formatMoney: (amount: number, code?: string) => string;
  /** Último recurso para nombrar líneas cuyo `product` es solo un id. */
  getProductName: (product: unknown) => string;
  /** Tickets ocultos en reportes: se listan igual (siguen sumando) pero marcados. */
  hiddenTxIds?: string[];
  sessionTurnLabel: string;
  payrollItem?: { baseSalary?: number; commissions?: number; totalSalary?: number; status?: 'paid' | 'pending' } | null;
  discrepancyInfo: DiscrepancyInfo;
  showDiscrepancy?: boolean;
  showShiftActions?: boolean;
  sessionHidden?: boolean;
  onClose: () => void;
  onHideSession?: () => void | Promise<void>;
  onVoidSession?: () => void;
  onOpenDiscrepancy: (session: CashRegisterSession) => void;
  onPrint: (sessionId: string) => void;
  onOpenTransaction: (transaction: Transaction) => void;
};

function havana(value?: string) {
  if (!value) return '-';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '-';
  return date.toLocaleString('es-CU', {
    timeZone: 'America/Havana', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function havanaTime(value?: string) {
  if (!value) return '-';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '-';
  return date.toLocaleTimeString('es-CU', { timeZone: 'America/Havana', hour: '2-digit', minute: '2-digit' });
}

/**
 * Shift detail: hours, payment mix, cash movements and the sold products with
 * their real variant and stored line total. Only completed, non-voided tickets
 * of this turn are counted.
 */
export function ReportsSessionDetailModal({
  session, allSessions, transactions, currencies, formatMoney, getProductName, hiddenTxIds, sessionTurnLabel,
  payrollItem, discrepancyInfo, showDiscrepancy = true, showShiftActions = true, sessionHidden = false,
  onClose, onHideSession, onVoidSession, onOpenDiscrepancy, onPrint,
  onOpenTransaction, 
}: Props) {
  const sessionTx = useMemo(
    () => getCompletedTransactionsForSession(session, transactions, allSessions),
    [session, transactions, allSessions],
  );
  const summary = useMemo(() => summarizeReportSales(sessionTx), [sessionTx]);
  const sessionTickets = useMemo(
    () => [...sessionTx].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()),
    [sessionTx],
  );
  const hiddenSet = useMemo(() => new Set(hiddenTxIds || []), [hiddenTxIds]);

  const paymentMix = useMemo(() => {
    // Cualquier moneda presente en los cobros debe mostrarse, incluso si ya no
    // está en la lista de monedas activas: omitirla hacía que la mezcla de
    // pagos no cuadrara con el total del turno.
    const codes = new Set<string>(currencies.map(currency => currency.code));
    for (const tx of sessionTx) {
      for (const payment of tx.payments || []) codes.add(payment.currencyCode);
      for (const change of tx.changePayments || []) codes.add(change.currencyCode);
    }
    return [...codes].map(code => {
      let cash = 0;
      let transfer = 0;
      for (const tx of sessionTx) {
        for (const payment of tx.payments || []) {
          if (payment.currencyCode !== code) continue;
          if (payment.method === 'cash') cash += payment.amount;
          else transfer += payment.amount;
        }
        for (const change of tx.changePayments || []) {
          if (change.currencyCode !== code) continue;
          if (change.method === 'cash') cash -= change.amount;
          else transfer -= change.amount;
        }
      }
      return { currencyCode: code, cash, transfer };
    }).filter(row => Math.abs(row.cash) >= 0.01 || Math.abs(row.transfer) >= 0.01);
  }, [currencies, sessionTx]);

  const movements = useMemo(
    () => [...(session.movements || [])].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()),
    [session.movements],
  );

  // `summarizeReportSales` nombra la fila con el catálogo embebido en la venta;
  // si la línea solo guardó el id, el nombre queda siendo el UUID. Se resuelve
  // contra el catálogo y, si tampoco está, se dice con claridad en lugar de
  // pintar un identificador opaco (o, peor, dejar que parezca otro producto).
  const productRowName = (product: { name: string; productId: string }) => {
    if (product.name && product.name !== product.productId) return product.name;
    const resolved = getProductName(product.productId);
    return resolved && resolved !== product.productId ? resolved : 'Producto sin nombre en el catálogo';
  };

  return (
    <div className="palmyra-overlay z-[var(--z-modal)] flex items-center justify-center overflow-hidden p-2 sm:p-4 animate-in fade-in duration-200">
      <div className="palmyra-modal-panel flex max-h-[94dvh] w-full max-w-lg flex-col overflow-hidden sm:max-h-[90dvh]">
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-base bg-secondary px-3.5 py-2.5 sm:px-4 sm:py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-violet-600 to-indigo-600 text-white shadow-sm">
              <Clock className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="palmyra-pill border border-rose-200 bg-white text-rose-700 dark:border-rose-900 dark:bg-slate-800 dark:text-rose-300 text-[10px]">
                  {sessionTurnLabel}
                </span>
                <span className={cn(
                  "palmyra-pill border text-[9px] font-black uppercase tracking-widest",
                  session.status === 'open' ? "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-300"
                    : session.status === 'cancelled' ? "border-red-200 bg-red-50 text-red-700 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-300"
                    : "border-base bg-subtle text-secondary",
                )}>
                  {getSessionStatusLabel(session)}
                </span>
              </div>
              <p className="mt-0.5 truncate text-[10px] sm:text-[11px] font-bold uppercase tracking-wider text-muted">
                {session.workerName || 'Vendedor'} · {session.openedAt ? havana(session.openedAt) : 'Sin apertura'}
              </p>
              <p className="mt-0.5 text-[9px] font-bold text-muted tabular-nums">
                Cierre: {formatBusinessDateLabel(session.businessDate) || havana(session.closedAt || session.closingDate)}
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-base bg-secondary text-muted hover:bg-subtle hover:text-primary" aria-label="Cerrar detalle del turno">
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="flex-1 space-y-3 overflow-y-auto px-3.5 py-3 text-primary custom-scrollbar sm:px-4 sm:py-3.5">
          {showDiscrepancy && discrepancyInfo && (
            <div className="flex items-center justify-between gap-2 rounded-2xl border border-amber-200 bg-amber-50 p-2.5 dark:border-amber-900/60 dark:bg-amber-950/40">
              <div className="flex min-w-0 items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
                <div className="min-w-0">
                  <span className="block text-[9px] font-black uppercase text-amber-800 dark:text-amber-300">
                    {discrepancyInfo.isForcedClose ? 'Cierre forzado' : 'Turno con descuadre'}
                  </span>
                  <span className="block truncate text-[9px] font-bold text-amber-950 dark:text-amber-200 tabular-nums">
                    {discrepancyInfo.totalShortageBase > 0 ? `Faltante: -${formatMoney(discrepancyInfo.totalShortageBase)} ` : ''}
                    {discrepancyInfo.totalOverageBase > 0 ? `Sobrante: +${formatMoney(discrepancyInfo.totalOverageBase)}` : ''}
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onOpenDiscrepancy(session)}
                className="shrink-0 rounded-lg bg-amber-600 px-2.5 py-1.5 text-[9px] font-black uppercase text-white hover:bg-amber-700"
              >
                Ver auditoría
              </button>
            </div>
          )}

          <div className="grid grid-cols-3 gap-1.5 sm:gap-2">
            {[
              { label: 'Ventas', value: formatMoney(summary.total) },
              { label: 'Tickets', value: String(summary.tickets) },
              { label: 'Unidades', value: String(summary.units) },
            ].map(metric => (
              <div key={metric.label} className="min-w-0 rounded-xl border border-base bg-subtle p-2">
                <p className="text-[9px] font-black uppercase tracking-wider text-muted">{metric.label}</p>
                <p className="mt-0.5 truncate text-[11px] sm:text-xs font-black text-primary tabular-nums">{metric.value}</p>
              </div>
            ))}
          </div>

          <section>
            <div className="mb-1.5 flex items-center justify-between">
              <p className="flex items-center gap-1.5 text-[9px] font-black uppercase tracking-widest text-muted">
                <Eye className="h-3 w-3" /> Tickets del turno ({sessionTickets.length})
              </p>
              {sessionTickets.some(tx => hiddenSet.has(tx.id)) ? (
                <span className="text-[8px] font-bold text-amber-700 dark:text-amber-300">Los marcados «Oculto» no salen en la lista de tickets, pero sí suman aquí</span>
              ) : (
                <span className="text-[8px] font-bold text-muted">Toca Ver para abrir el comprobante</span>
              )}
            </div>
            {sessionTickets.length === 0 ? (
              <p className="rounded-xl border border-dashed border-base px-2.5 py-2 text-center text-[10px] font-bold text-muted">
                Este turno no tiene tickets completados.
              </p>
            ) : (
              <div className="max-h-56 space-y-1.5 overflow-y-auto pr-0.5 custom-scrollbar">
                {sessionTickets.map(tx => (
                  <div key={tx.id} className="rounded-xl border border-base bg-subtle p-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-[10px] sm:text-[11px] font-black uppercase tracking-tight text-primary" title={`Ticket ${ticketDisplay(tx.ticketNumber, tx.id)}`}>
                          Ticket {ticketDisplay(tx.ticketNumber, tx.id)}
                          {hiddenSet.has(tx.id) && (
                            <span className="ml-1.5 rounded border border-amber-200 bg-amber-50 px-1 py-0.5 text-[8px] font-black uppercase tracking-wider text-amber-700 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300">
                              Oculto
                            </span>
                          )}
                        </p>
                        <p className="text-[9px] font-bold uppercase text-muted tabular-nums">
                          {formatBusinessDateLabel(saleBusinessDateYMD(tx))
                            ? `${formatBusinessDateLabel(saleBusinessDateYMD(tx))} · ${havanaTime(tx.date)}`
                            : havana(tx.date)} · {tx.items?.length || 0} productos
                        </p>
                      </div>
                      <span className="shrink-0 text-[10px] sm:text-[11px] font-black text-primary tabular-nums">{formatMoney(tx.total)}</span>
                    </div>
                    <div className="mt-1.5">
                      <button
                        type="button"
                        onClick={() => onOpenTransaction(tx)}
                        className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg border border-base bg-secondary px-2 text-[10px] font-black uppercase tracking-wide text-primary hover:bg-subtle"
                        title="Ver el comprobante completo de este ticket"
                      >
                        <Eye className="h-3.5 w-3.5" /> Ver comprobante
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section>
            <p className="mb-1.5 text-[9px] font-black uppercase tracking-widest text-muted">Ventas por método de pago</p>
            {paymentMix.length === 0 ? (
              <p className="rounded-xl border border-dashed border-base px-2.5 py-2 text-[10px] font-bold text-muted">Sin cobros registrados.</p>
            ) : (
              <div className="overflow-x-auto pb-1">
                <div className="grid grid-cols-1 gap-1.5 sm:min-w-[28rem] sm:grid-cols-2 sm:gap-2">
                  {paymentMix.map(row => (
                    <div key={row.currencyCode} className="min-w-0 rounded-xl border border-base bg-subtle p-2">
                      <div className="mb-1 border-b border-base/60 pb-1 text-[9px] font-black uppercase text-primary">{row.currencyCode}</div>
                      {Math.abs(row.cash) > 0.01 && (
                        <div className="flex justify-between gap-2 text-[9px] font-bold text-muted">
                          <span>Efectivo</span><span className="shrink-0 font-mono tabular-nums text-emerald-600 dark:text-emerald-400">{formatMoney(row.cash, row.currencyCode)}</span>
                        </div>
                      )}
                      {Math.abs(row.transfer) > 0.01 && (
                        <div className="flex justify-between gap-2 text-[9px] font-bold text-muted">
                          <span>Transferencia</span><span className="shrink-0 font-mono tabular-nums text-blue-600 dark:text-blue-400">{formatMoney(row.transfer, row.currencyCode)}</span>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>

          <section>
            <div className="mb-1.5 flex items-center justify-between">
              <p className="text-[9px] font-black uppercase tracking-widest text-muted">
                Egresos, gastos e ingresos ({movements.length})
              </p>
              <span className="text-[8px] font-bold text-muted">Comprobantes separados de las ventas</span>
            </div>
            {movements.length === 0 ? (
              <p className="rounded-xl border border-dashed border-base px-2.5 py-2 text-center text-[10px] font-bold text-muted">
                No hay movimientos de caja registrados en este turno.
              </p>
            ) : (
              <div className="space-y-1.5">
                {movements.map(movement => (
                  <CashMovementTicket
                    key={movement.id}
                    movement={movement}
                    workerName={session.workerName}
                    formatMoney={formatMoney}
                    compact
                  />
                ))}
              </div>
            )}
          </section>

          <section>
            <div className="mb-1.5 flex items-center justify-between">
              <p className="flex items-center gap-1.5 text-[9px] font-black uppercase tracking-widest text-muted">
                <Package className="h-3 w-3" /> Productos vendidos ({summary.products.length})
              </p>
              <span className="text-[8px] font-bold text-muted">{summary.units} unidades</span>
            </div>
            {summary.products.length === 0 ? (
              <p className="rounded-xl border border-dashed border-base px-2.5 py-3 text-center text-[10px] font-bold uppercase text-muted">
                No hay productos vendidos en este turno.
              </p>
            ) : (
              <div className="max-h-48 space-y-1 overflow-y-auto pr-0.5 custom-scrollbar">
                {(() => {
                  const linesTotal = summary.products.reduce((sum, product) => sum + product.revenue, 0);
                  if (Math.abs(linesTotal - summary.total) <= 0.01) return null;
                  return (
                    <p className="rounded-xl border border-amber-200 bg-amber-50 px-2 py-1.5 text-[8px] font-bold text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300">
                      La suma de las líneas ({formatMoney(linesTotal)}) no coincide con el total guardado de los
                      tickets ({formatMoney(summary.total)}). Se muestran los importes guardados; el total del turno es el de los tickets.
                    </p>
                  );
                })()}
                {summary.products.map(product => (
                  <div key={product.key} className="flex items-center justify-between gap-2 rounded-xl border border-base bg-subtle p-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-base bg-secondary text-[9px] font-black text-rose-600 dark:text-rose-400 tabular-nums">
                        {product.quantity}
                      </span>
                      <div className="min-w-0">
                        <p className="truncate text-[9px] sm:text-[10px] font-black uppercase tracking-tight text-primary">{productRowName(product)}</p>
                        <p className="truncate text-[8px] sm:text-[9px] font-bold uppercase text-muted">
                          {product.variant || 'Sin variante'}
                          {product.missingCostUnits > 0 ? ' · costo incompleto' : ''}
                        </p>
                      </div>
                    </div>
                    <span className="ml-2 shrink-0 text-[10px] sm:text-[11px] font-black text-primary tabular-nums">{formatMoney(product.revenue)}</span>
                  </div>
                ))}
              </div>
            )}
          </section>

          {payrollItem && (
            <section className="space-y-1.5 rounded-2xl border border-emerald-200 bg-emerald-50/60 p-3 dark:border-emerald-900/40 dark:bg-emerald-950/30">
              <div className="flex items-center justify-between gap-2 text-[9px] font-black uppercase tracking-widest text-emerald-800 dark:text-emerald-300">
                <span>Liquidación salarial del turno</span>
                <span className={cn(
                  "palmyra-pill text-[9px] font-black uppercase",
                  payrollItem.status === 'paid'
                    ? "bg-emerald-200 text-emerald-900 dark:bg-emerald-900 dark:text-emerald-100"
                    : "bg-amber-100 text-amber-900 dark:bg-amber-900 dark:text-amber-100",
                )}>
                  {payrollItem.status === 'paid' ? 'Pagado' : 'Pendiente'}
                </span>
              </div>
              <div className="flex justify-between gap-2 text-[10px] sm:text-[11px] text-muted">
                <span>Salario base</span><span className="shrink-0 font-bold text-primary tabular-nums">{formatMoney(payrollItem.baseSalary || 0)}</span>
              </div>
              <div className="flex justify-between gap-2 text-[10px] sm:text-[11px] text-emerald-700 dark:text-emerald-400">
                <span>Comisiones</span><span className="shrink-0 font-bold tabular-nums">+{formatMoney(payrollItem.commissions || 0)}</span>
              </div>
              <div className="flex justify-between gap-2 border-t border-emerald-200/60 pt-1 text-xs font-black text-primary dark:border-emerald-900/60">
                <span>Total salario</span>
                <span className="shrink-0 text-emerald-700 dark:text-emerald-400 tabular-nums">{formatMoney(payrollItem.totalSalary || 0)}</span>
              </div>
            </section>
          )}

          <p className="flex items-center gap-1.5 text-[9px] font-bold uppercase tracking-wide text-muted">
            <Clock className="h-3 w-3 shrink-0" /> Solo se suman tickets completados y no anulados de este turno.
          </p>
        </div>

        <footer className="shrink-0 border-t border-base bg-subtle px-3.5 py-2.5 sm:px-4 sm:py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <span className="block text-[9px] font-black uppercase tracking-widest text-muted">Total ventas turno</span>
              <span className="text-base font-black tabular-nums text-rose-600 dark:text-rose-400">{formatMoney(summary.total)}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => onPrint(session.id)}
                className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-gradient-to-r from-violet-600 to-indigo-600 px-3 text-[10px] font-black uppercase tracking-wider text-white hover:shadow-md active:scale-95"
              >
                <Printer className="h-4 w-4 shrink-0" /> Imprimir
              </button>
            </div>
          </div>
          {showShiftActions && (onHideSession || onVoidSession) && (
            <div className="mt-2 grid grid-cols-2 gap-2">
              {onHideSession && (
                <button
                  type="button"
                  onClick={() => void onHideSession()}
                  className="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl border border-amber-200 bg-amber-50 px-2 text-[10px] font-black uppercase tracking-wider text-amber-700 hover:bg-amber-100 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300"
                  title="Oculta o restaura el turno completo en la lista de reportes. No borra ventas ni toca el inventario."
                >
                  {sessionHidden ? <Eye className="h-4 w-4 shrink-0" /> : <EyeOff className="h-4 w-4 shrink-0" />}
                  {sessionHidden ? 'Mostrar turno' : 'Ocultar turno'}
                </button>
              )}
              {onVoidSession && (
                <button
                  type="button"
                  onClick={onVoidSession}
                  className="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl border border-rose-300 bg-rose-50 px-2 text-[10px] font-black uppercase tracking-wider text-rose-700 hover:bg-rose-100 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300"
                  title="Elimina el turno completo, devuelve el stock y guarda el motivo"
                >
                  <Trash2 className="h-4 w-4 shrink-0" /> Eliminar turno
                </button>
              )}
            </div>
          )}
          {showShiftActions && (onHideSession || onVoidSession) && (
            <p className="mt-1.5 text-center text-[9px] font-bold uppercase tracking-wide text-muted">
              Estas acciones aplican al turno completo, no a un ticket suelto.
            </p>
          )}
        </footer>
      </div>
    </div>
  );
}
