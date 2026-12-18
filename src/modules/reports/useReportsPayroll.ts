import { useMemo } from 'react';
import { matchesReportDateFilter } from './utils/reportDateFilter';
import { getCompletedTransactionsForSession } from './utils/reportSessionCalculations';
import { findSessionEmployeeUser } from '../../services/employeeCompensation';
import { getSessionTurnLabel } from './utils/sessionTurnLabels';
import { getLocalDateYMD, normalizeBusinessDateYMD } from '../../utils/dateUtils';
import type {
  CashRegisterSession,
  Product,
  SalarySettlement,
  Transaction,
  User,
} from '../../types';

type PayrollRow = {
  settlementId?: string;
  sessionId: string;
  turnLabel: string;
  date: string;
  /** Día de negocio del turno (`YYYY-MM-DD`): el mismo que filtra la lista de turnos. */
  reportDateYMD: string;
  workerName: string;
  userId: string;
  branchId: string;
  baseSalary: number;
  commissions: number;
  totalSalary: number;
  discrepancyDeduction: number;
  totalSales: number;
  totalItems: number;
  status: 'pending' | 'paid';
  sessionTx: Transaction[];
};

type AggregatedPayrollRow = {
  userId: string;
  workerName: string;
  shiftsCount: number;
  totalSales: number;
  totalBaseSalary: number;
  totalCommissions: number;
  totalDeductions: number;
  totalSalary: number;
  pendingSalary: number;
  paidSalary: number;
};

export function useReportsPayroll(params: {
  closedSessions: CashRegisterSession[];
  /**
   * Turnos conciliados completos. La nómina debe usar la MISMA atribución que
   * el listado y el detalle: sin ella, un ticket heredado sin `sessionId` se
   * imputaba por ventana en cada turno solapado y sus comisiones se pagaban
   * dos veces.
   */
  allSessions?: readonly CashRegisterSession[];
  salarySettlements: SalarySettlement[];
  transactions: Transaction[];
  userById: Map<string, User>;
  userByName: Map<string, User>;
  productById: Map<string, Product>;
  sessionTurnMap: Map<string, string>;
  selectedBranchFilter: string;
  selectedWorkerFilter?: string;
  selectedFilterDate: string;
  sessionFilter: 'all' | 'today' | 'yesterday' | 'custom';
  companyCompensation?: { mode: 'fixed_product' | 'sales_percent'; percentRate: number };
}) {
  const {
    closedSessions,
    allSessions,
    salarySettlements,
    transactions,
    userById,
    productById,
    sessionTurnMap,
    selectedBranchFilter,
    selectedWorkerFilter = 'all',
    selectedFilterDate,
    sessionFilter,
    companyCompensation = { mode: 'fixed_product', percentRate: 0 },
  } = params;

  const payrollList = useMemo<PayrollRow[]>(() => {
    const settlementMap = new Map<string, SalarySettlement>();
    salarySettlements.forEach(settlement => settlementMap.set(settlement.sessionId, settlement));
    const allUsers = Array.from(userById.values());

    return closedSessions.map(session => {
      const turnLabel = getSessionTurnLabel(session, sessionTurnMap);
      // Payroll must never count voided/refunded/pending tickets as completed sales.
      // Reports can contain a broader transaction cache than the active POS.
      // Autoridad única de atribución (turno = tickets estancados + dueño
      // determinista para los heredados). Antes la nómina reimplementaba la
      // ventana con `tx.date` (instante de creación, no fecha de negocio) y sin
      // exclusividad: el mismo ticket podía computar en dos turnos y sus
      // comisiones pagarse dos veces.
      const sessionTx = getCompletedTransactionsForSession(session, transactions, allSessions);
      const totalSales = sessionTx.reduce((sum, tx) => sum + Math.max(0, Number(tx.total) || 0), 0);
      const totalItems = sessionTx.reduce(
        (sum, tx) => sum + (tx.items || []).reduce((itemsSum, item) => itemsSum + Math.max(0, Number(item.quantity) || 0), 0),
        0
      );

      const existing = settlementMap.get(session.id);
      const emp = findSessionEmployeeUser(session, allUsers, existing?.userName);
      const workerName = emp?.name || session.workerName || existing?.userName || 'Vendedor';

      let commissions = existing?.commissions || 0;
      if (!existing) {
        const eligibleSellerIds = new Set<string>([session.userId, session.employeeId || '', ...(session.workingEmployeeIds || [])].filter(Boolean));
        commissions = Array.from(eligibleSellerIds).reduce((sum, sellerId) => {
          return sum + sessionTx.reduce((sellerSum, tx) => {
            const sellers = tx.sellerEmployeeIds?.length ? tx.sellerEmployeeIds : [tx.userId];
            if (!sellers.includes(sellerId)) return sellerSum;
            const splitFactor = Math.max(1, sellers.length);
            if (companyCompensation.mode === 'sales_percent') {
              return sellerSum + (Math.max(0, Number(tx.total) || 0) * companyCompensation.percentRate / 100) / splitFactor;
            }
            return sellerSum + (tx.items || []).reduce((itemSum, item) => {
              const productSnapshot = typeof item.product === 'string' ? undefined : item.product;
              const productId = typeof item.product === 'string' ? item.product : item.product?.id;
              const product = productById.get(productId || '');
              const commissionValue = product?.commissionValue ?? productSnapshot?.commissionValue ?? (item as any).product_snapshot?.commissionValue ?? (item as any).commissionValue ?? 0;
              return itemSum + (Math.max(0, Number(commissionValue) || 0) * Math.max(0, Number(item.quantity) || 0)) / splitFactor;
            }, 0);
          }, 0);
        }, 0);
      }

      const baseSalary = existing?.baseSalary ?? (companyCompensation.mode === 'sales_percent' ? 0 : Math.max(0, Number(emp?.baseSalary) || 0));
      const discrepancyDeduction = Math.max(0, Number(existing?.discrepancyDeduction) || 0, Number(session.discrepancyDeductionApplied) || 0);
      const totalSalary = Math.max(0, baseSalary + commissions - discrepancyDeduction);
      const status = existing?.status === 'paid' ? 'paid' : 'pending';
      const date = existing?.date || session.closingDate || session.closedAt || session.openedAt;
      // El filtro de nómina debe usar el día de negocio del turno, no la hora
      // de cierre: un turno con fecha retroactiva se lista en `businessDate` y
      // la nómina desaparecía en ese filtro (o aparecía en otro día).
      const reportDateYMD = normalizeBusinessDateYMD(session.businessDate) || getLocalDateYMD(date);

      return {
        settlementId: existing?.id,
        sessionId: session.id,
        turnLabel,
        date,
        reportDateYMD,
        workerName,
        userId: emp?.id || session.employeeId || session.userId,
        branchId: session.branchId,
        baseSalary,
        commissions,
        totalSalary,
        discrepancyDeduction,
        totalSales,
        totalItems,
        status,
        sessionTx,
      };
    });
  }, [
    closedSessions,
    salarySettlements,
    transactions,
    userById,
    productById,
    sessionTurnMap,
    companyCompensation,
  ]);

  const filteredPayrollList = useMemo(
    () =>
      payrollList.filter(item => {
        if (selectedBranchFilter !== 'all' && item.branchId !== selectedBranchFilter) return false;
        if (selectedWorkerFilter !== 'all' && item.userId !== selectedWorkerFilter) return false;

        if (!matchesReportDateFilter(item.reportDateYMD || item.date, selectedFilterDate, sessionFilter)) return false;
        return true;
      }),
    [payrollList, selectedBranchFilter, selectedWorkerFilter, selectedFilterDate, sessionFilter]
  );

  const aggregatedPayrollByWorker = useMemo<AggregatedPayrollRow[]>(() => {
    const map = new Map<string, AggregatedPayrollRow>();

    filteredPayrollList.forEach(item => {
      const key = item.userId || item.workerName;
      if (!map.has(key)) {
        map.set(key, {
          userId: item.userId,
          workerName: item.workerName,
          shiftsCount: 0,
          totalSales: 0,
          totalBaseSalary: 0,
          totalCommissions: 0,
          totalDeductions: 0,
          totalSalary: 0,
          pendingSalary: 0,
          paidSalary: 0,
        });
      }

      const aggregate = map.get(key)!;
      aggregate.shiftsCount += 1;
      aggregate.totalSales += item.totalSales;
      aggregate.totalBaseSalary += item.baseSalary;
      aggregate.totalCommissions += item.commissions;
      aggregate.totalDeductions += item.discrepancyDeduction;
      aggregate.totalSalary += item.totalSalary;
      if (item.status === 'paid') aggregate.paidSalary += item.totalSalary;
      else aggregate.pendingSalary += item.totalSalary;
    });

    return Array.from(map.values());
  }, [filteredPayrollList]);

  return { payrollList, filteredPayrollList, aggregatedPayrollByWorker };
}
