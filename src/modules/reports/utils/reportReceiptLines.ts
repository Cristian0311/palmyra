import type { CashRegisterSession, Product, Transaction, InventoryTransfer } from '../../../types';
import type { SessionDiscrepancyInfo } from './getSessionDiscrepancyInfo';

type MoneyFormatter = (amount: number, currencyCode?: string) => string;
type LineFormatter = (label: string, value: string | number, width?: number) => string;

/**
 * La pantalla agrupa en hora cubana; imprimir con la zona horaria del equipo
 * podía fechar el cierre un día distinto al que muestra el reporte.
 */
function havanaDate(value?: string | Date | null): string {
  const date = new Date(value ?? NaN);
  if (!Number.isFinite(date.getTime())) return '-';
  return date.toLocaleDateString('es-CU', { timeZone: 'America/Havana', day: '2-digit', month: '2-digit', year: 'numeric' });
}

function havanaTime(value?: string | Date | null): string {
  const date = new Date(value ?? NaN);
  if (!Number.isFinite(date.getTime())) return '-';
  return date.toLocaleTimeString('es-CU', { timeZone: 'America/Havana', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}

type ShiftPayrollItem = {
  baseSalary: number;
  commissions: number;
  totalSalary: number;
  status: string;
  discrepancyDeduction?: number;
};

export function buildShiftReceiptLines(
  session: CashRegisterSession,
  deps: {
    branchName: string;
    sequentialTurn: string | number;
    workerName: string;
    transactions: Transaction[];
    products: Product[];
    payrollItem?: ShiftPayrollItem;
    getProductName: (product: unknown) => string;
    formatMoney: MoneyFormatter;
    format58mmLine: LineFormatter;
  },
): string[] {
  const { branchName, sequentialTurn, workerName, transactions, products, payrollItem, getProductName, formatMoney, format58mmLine } = deps;
  const validTransactions = transactions.filter(tx =>
    tx.status === 'completed' && !tx.deletedAt && !String(tx.notes || '').startsWith('AJUSTE_')
  );
  // Misma base que la pantalla (`summarizeReportSales`): solo importes positivos.
  const totalSales = validTransactions.reduce((sum, tx) => sum + Math.max(0, Number(tx.total) || 0), 0);
  const totalItems = validTransactions.reduce((sum, tx) => sum + (tx.items || []).reduce((s, i) => s + (Number(i.quantity) || 0), 0), 0);
  const grouped: {[key: string]: {name: string; quantity: number; total: number}} = {};

  validTransactions.forEach(tx => {
    (tx.items || []).forEach(item => {
      const prodObj = typeof item.product === 'object' ? item.product : products.find(p => p.id === (item.product as unknown as string));
      // Agrupar por producto+variante (como el detalle del turno), no por nombre:
      // dos variantes del mismo perfume no deben fundirse en una sola línea.
      const productId = typeof item.product === 'string' ? item.product : prodObj?.id || String(item.product ?? '');
      const variant = item.variantLabel || '';
      const rawName = prodObj?.name || getProductName(item.product);
      // «Sin nombre» cabe en las 16 columnas del ticket; la etiqueta larga se
      // truncaba y salía ilegible («Sin nombre en ca»).
      const name = rawName === productId ? 'Sin nombre' : rawName;
      const key = JSON.stringify([productId, variant]);
      if (!grouped[key]) grouped[key] = { name: variant ? `${name} ${variant}` : name, quantity: 0, total: 0 };
      grouped[key].quantity += Number(item.quantity) || 0;
      // El total guardado de la línea manda; price×quantity solo si no existe
      // (descuentos y ediciones de precio quedan reflejados como en pantalla).
      const fallbackPrice = Number(item.price ?? prodObj?.price ?? 0) || 0;
      const lineTotal = typeof item.total === 'number' && Number.isFinite(item.total)
        ? item.total
        : fallbackPrice * (Number(item.quantity) || 0);
      grouped[key].total += lineTotal;
    });
  });

  const lines: string[] = [
    "CENTER|BOLD|PALMYRA",
    `CENTER|${(branchName || 'Sucursal Principal').toUpperCase()}`,
    "CENTER|BOLD|CIERRE DE TURNO",
    "---",
    format58mmLine("FECHA:", havanaDate(session.closingDate || session.closedAt || session.openedAt), 32),
    format58mmLine("HORA:", havanaTime(session.closingDate || session.closedAt || session.openedAt), 32),
    format58mmLine("TURNO:", sequentialTurn, 32),
    format58mmLine("TRABAJADOR:", workerName.slice(0, 18), 32),
    "---",
    "BOLD|DETALLE PRODUCTOS:",
  ];
  const itemsList = Object.values(grouped);
  if (itemsList.length === 0) lines.push("Sin productos vendidos");
  else itemsList.forEach(item => lines.push(format58mmLine(`${item.quantity}x ${item.name.slice(0, 16)}`, formatMoney(item.total), 32)));
  const detailTotal = itemsList.reduce((sum, item) => sum + item.total, 0);
  if (Math.abs(totalSales - detailTotal) > 0.01) {
    const difference = Math.abs(totalSales - detailTotal);
    lines.push(
      "---",
      "BOLD|REVISAR DIFERENCIA DE DETALLE",
      format58mmLine(totalSales > detailTotal ? "FALTA DETALLE:" : "DETALLE EXCEDE:", formatMoney(difference), 32),
    );
  }
  lines.push("---", format58mmLine("TOTAL VENTAS:", formatMoney(totalSales), 32), format58mmLine("ITEMS VENDIDOS:", `${totalItems}`, 32));

  if (payrollItem) {
    const deduction = Math.max(0, Number(payrollItem.discrepancyDeduction) || 0);
    lines.push(
      "---",
      "BOLD|LIQUIDACION SALARIO:",
      format58mmLine("Salario Base:", formatMoney(payrollItem.baseSalary), 32),
      format58mmLine("Comisiones:", formatMoney(payrollItem.commissions), 32),
      // Sin esta línea el total neto no cuadraba con base + comisiones.
      ...(deduction > 0 ? [format58mmLine("Desc. Descuadre:", `-${formatMoney(deduction)}`, 32)] : []),
      format58mmLine("TOTAL SALARIO:", formatMoney(payrollItem.totalSalary), 32),
      format58mmLine("Estado:", payrollItem.status === 'paid' ? 'PAGADO' : 'PENDIENTE', 32),
    );
  }
  lines.push("---","CENTER|Firma Trabajador: ___________","CENTER|Firma Supervisor: ___________","CENTER|PALMYRA SISTEMA POS");
  return lines;
}

export function buildDiscrepancyReceiptLines(
  session: CashRegisterSession,
  info: SessionDiscrepancyInfo,
  deps: { branchName: string; sequentialTurn: string | number; workerName: string; formatMoney: MoneyFormatter; format58mmLine: LineFormatter },
): string[] {
  const { branchName, sequentialTurn, workerName, formatMoney, format58mmLine } = deps;
  const lines: string[] = [
    "CENTER|BOLD|PALMYRA",
    `CENTER|${(branchName || 'Sucursal Principal').toUpperCase()}`,
    "CENTER|BOLD|AUDITORIA DE DESCUADRE",
    "CENTER|CIERRE FORZADO DE CAJA",
    "---",
    format58mmLine("FECHA:", havanaDate(session.closingDate || session.closedAt || session.openedAt), 32),
    format58mmLine("HORA:", havanaTime(session.closingDate || session.closedAt || session.openedAt), 32),
    format58mmLine("TURNO:", sequentialTurn, 32),
    format58mmLine("CAJERO:", workerName.slice(0, 18), 32),
    "---",
    "BOLD|DETALLE DE DIFERENCIAS:",
  ];
  info.details.forEach(d => {
    const methodLabel = d.method === 'cash' ? 'EFEC' : 'TRANSF';
    const typeLabel = d.difference > 0 ? 'SOBRANTE' : 'FALTANTE';
    lines.push(
      format58mmLine(`${d.currencyCode} (${methodLabel})`, `${d.actual.toFixed(2)} / ${d.expected.toFixed(2)}`, 32),
      format58mmLine(`DIFERENCIA:`, `${typeLabel} ${Math.abs(d.difference).toFixed(2)}`, 32),
    );
  });
  lines.push("---");
  if (info.totalShortageBase > 0) lines.push(format58mmLine("TOTAL FALTANTE:", formatMoney(info.totalShortageBase), 32));
  if (info.totalOverageBase > 0) lines.push(format58mmLine("TOTAL SOBRANTE:", formatMoney(info.totalOverageBase), 32));
  if (info.deducted) lines.push(format58mmLine("DESC. SALARIO:", `-${formatMoney(info.deductionAmount)}`, 32));
  if (session.auditNotes) {
    lines.push("---");
    lines.push(`NOTA: ${session.auditNotes.slice(0, 30)}`);
  }
  lines.push("---","CENTER|Firma Cajero: ____________","CENTER|Firma Auditor: ___________","CENTER|PALMYRA SISTEMA POS");
  return lines;
}

export function buildCashMovementReceiptLines(
  movement: {
    turnLabel: string;
    branchName: string;
    workerName: string;
    type: 'income' | 'expense';
    amount: number;
    currencyCode: string;
    description: string;
    date: string;
  },
  deps: { formatMoney: MoneyFormatter; format58mmLine: LineFormatter },
): string[] {
  const { formatMoney, format58mmLine } = deps;
  return [
    "CENTER|BOLD|PALMYRA POS",
    `CENTER|${movement.branchName.toUpperCase()}`,
    `CENTER|BOLD|VALE DE ${movement.type === 'income' ? 'INGRESO (ENTRADA)' : 'EGRESO (GASTO)'}`,
    "---",
    format58mmLine("FECHA:", havanaDate(movement.date), 32),
    format58mmLine("HORA:", havanaTime(movement.date), 32),
    format58mmLine("TURNO:", movement.turnLabel, 32),
    format58mmLine("CAJERO:", movement.workerName.slice(0, 18), 32),
    "---",
    format58mmLine("CONCEPTO:", movement.description.slice(0, 20), 32),
    format58mmLine("TIPO:", movement.type === 'income' ? 'ENTRADA DE CAJA' : 'GASTO / SALIDA', 32),
    format58mmLine("MONEDA:", movement.currencyCode, 32),
    format58mmLine("IMPORTE:", formatMoney(movement.amount, movement.currencyCode), 32),
    "---",
    "CENTER|Firma Entrega: ___________",
    "CENTER|Firma Recibe:  ___________",
    "CENTER|COMPROBANTE DE CAJA",
  ];
}

export function buildTransferReceiptLines(
  transfer: InventoryTransfer,
  deps: {
    businessName: string;
    userName: string;
    fromBranchName: string;
    toBranchName: string;
    width: '58mm' | '80mm';
    formatMoney: MoneyFormatter;
    format58mmLine: LineFormatter;
  },
): string[] {
  const { businessName, userName, fromBranchName, toBranchName, width, format58mmLine } = deps;
  const dateStr = havanaDate(transfer.date);
  const timeStr = havanaTime(transfer.date);
  const cols = width === '58mm' ? 32 : 48;
  return [
    "CENTER|BOLD|" + businessName,
    "CENTER|VALE DE TRANSFERENCIA STOCK",
    "---",
    format58mmLine("FECHA:", dateStr, cols),
    format58mmLine("HORA:", timeStr, cols),
    format58mmLine("ORIGEN:", fromBranchName, cols),
    format58mmLine("DESTINO:", toBranchName, cols),
    format58mmLine("RESPONSABLE:", userName, cols),
    "---",
    "PRODUCTO | VAR | CANT",
    `${transfer.productName} | ${transfer.variantLabel || 'Base'} | ${transfer.quantity} uds`,
    "---",
    format58mmLine("TOTAL UDS:", `${transfer.quantity} UDS`, cols),
    "---",
    "CENTER|EMITIDO Y REGISTRADO",
  ];
}
