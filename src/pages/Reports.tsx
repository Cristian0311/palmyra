import { useReportsExport } from '../modules/reports/hooks/useReportsExport';
import { useShallow } from 'zustand/react/shallow';
import React, { Suspense, useCallback, useState, useMemo, useRef, useEffect } from "react";
import { lazyWithRetry } from '../lib/lazyChunk';
import { 
  TrendingUp, DollarSign, Calculator, Package, User, Users, Eye, EyeOff,
  ArrowDownRight, ArrowUpRight, ArrowLeftRight, ArrowRight, History, Download, Printer, CheckCircle2, 
  Clock, AlertCircle, AlertTriangle, FileSpreadsheet, ChevronDown, Check, Search,
  BarChart3, Brain, ListChecks, ShieldAlert, Loader2, Trash2,
  HelpCircle, Edit3, FileText, CheckCircle, ArrowRightLeft
} from "lucide-react";
import { useStore } from "../store/useStore";
import { Transaction, Product, CashRegisterSession, CashMovement } from "../types";

import { ReportsSalesTab } from "../components/reports/ReportsSalesTab";
import { ReportsPayrollTab } from "../components/reports/ReportsPayrollTab";
import { CashMovementTicket } from "../components/cash/CashMovementTicket";
import { ReportsTransactionDetailModal } from "../components/reports/ReportsTransactionDetailModal";
import { buildCashMovementReceiptLines, buildDiscrepancyReceiptLines, buildShiftReceiptLines } from '../modules/reports/utils/reportReceiptLines';
import { getSessionDiscrepancyInfo as getSessionDiscrepancyInfoUtil } from '../modules/reports/utils/getSessionDiscrepancyInfo';
import { buildDetailedMovements, calculatePerfectSessionBalances, getCompletedTransactionsForSession } from '../modules/reports/utils/reportSessionCalculations';
import { useReportsPrinting } from '../modules/reports/hooks/useReportsPrinting';
import { cn } from "../lib/utils";
import { InfoTooltip } from "../components/InfoTooltip";
import { ReportsStatBubbles } from "../components/reports/ReportsStatBubbles";
import { getLocalDateYMD } from "../utils/dateUtils";
import { matchesReportDateFilter } from '../modules/reports/utils/reportDateFilter';
import { findSessionEmployeeUser } from '../services/employeeCompensation';
import { useReportsContext } from "../modules/reports/useReportsContext";
import { useReportsPayroll } from "../modules/reports/useReportsPayroll";
import { useReportsSessions } from "../modules/reports/useReportsSessions";
import { getSessionTurnLabel } from "../modules/reports/utils/sessionTurnLabels";
import { useReportsAnalytics } from "../hooks/useReportsAnalytics";
import type { ExcelExportData } from "../utils/excelExport";
import { useReportVisibility } from "../modules/reports/hooks/useReportVisibility";
import { ReportsHistoryPager } from "../components/reports/ReportsHistoryPager";
import PlanFeatureGate from "../components/PlanFeatureGate";
import { decidePlanFeature } from "../services/planAccess";
import { usePlanCode } from "../hooks/usePlanCode";
import { getActiveTenant } from "../services/tenant";
import { loadCompensationSettings } from "../services/team";

import { ReportsOverview } from '../components/reports/ReportsOverview';
import { ReportsFilters } from '../components/reports/ReportsFilters';
import { ReportsVoidDialog } from '../components/reports/ReportsVoidDialog';
import { ReportsSessionDetailModal } from '../components/reports/ReportsSessionDetailModal';
import { canVoidSales } from '../store/utils/localVoidTransaction';
const ReportsCharts = lazyWithRetry(() => import("../components/reports/ReportsCharts"));
const ReportsSelectedTransferModal = lazyWithRetry(() => import("./ReportsSelectedTransferModal"));
const ReportsDiscrepancyDetailModal = lazyWithRetry(() => import("./ReportsDiscrepancyDetailModal"));
const ReportsMovementDetailModal = lazyWithRetry(() => import("./ReportsMovementDetailModal"));
const ReportsPrintableSession = lazyWithRetry(() => import("./ReportsPrintableSession"));

export default function Reports() {
  const [companyCompensation, setCompanyCompensation] = useState<{ mode: 'fixed_product' | 'sales_percent'; percentRate: number }>({ mode: 'fixed_product', percentRate: 0 });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const tenant = await getActiveTenant();
        if (!tenant?.companyId) return;
        const settings = await loadCompensationSettings(tenant.companyId);
        if (!cancelled) setCompanyCompensation({ mode: settings.mode, percentRate: Math.max(0, Math.min(100, Number(settings.percentRate) || 0)) });
      } catch (error) {
        console.warn('[Reports] No se pudo cargar la compensación global:', error);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const store = useStore(useShallow((state) => ({
    addNotification: state.addNotification,
    bootstrapCloudData: (state as any).bootstrapCloudData as ((options?: { force?: boolean }) => Promise<boolean>) | undefined,
    loadOlderSalesHistory: (state as any).loadOlderSalesHistory as ((options?: { limit?: number }) => Promise<{ added: number; hasMore: boolean }>) | undefined,
    addSalarySettlement: state.addSalarySettlement,
    bankCards: state.bankCards,
    bankTransactions: state.bankTransactions,
    branches: state.branches,
    cancelSession: state.cancelSession,
    cashSessions: state.cashSessions,
    categories: state.categories,
    currencies: state.currencies,
    currentUser: state.currentUser,
    customers: state.customers,
    deleteTransaction: state.deleteTransaction,
    getBaseCurrency: state.getBaseCurrency,
    inventory: state.inventory,
    products: state.products,
    receiptConfig: state.receiptConfig,
    returns: state.returns,
    salarySettlements: state.salarySettlements,
    supplierOrders: state.supplierOrders,
    transactions: state.transactions,
    transfers: state.transfers,
    updateCashSession: state.updateCashSession,
    updateSalarySettlement: state.updateSalarySettlement,
    users: state.users,
    warranties: state.warranties,
  })));

  // Keep stable references on local state changes so heavy report analytics do not
  // recompute merely because a modal, filter or input changed.
  const transactions = useMemo(() => (store.transactions || []).filter(t => !t.deletedAt), [store.transactions]);
  const cashSessions = useMemo(() => (store.cashSessions || []).filter(s => !s.deletedAt), [store.cashSessions]);
  const users = store.users || [];
  const branches = store.branches || [];
  const currencies = store.currencies || [];
  const warranties = store.warranties || [];
  const returns = store.returns || [];
  const supplierOrders = store.supplierOrders || [];
  const products = store.products || [];
  const inventory = store.inventory || [];
  const transfers = store.transfers || [];
  const bankTransactions = store.bankTransactions || [];
  const bankCards = store.bankCards || [];
  const customers = store.customers || [];
  const categories = store.categories || [];
  const salarySettlements = store.salarySettlements || [];

  const [sessionsVisibleCount, setSessionsVisibleCount] = useState(50);
  const [discrepancyVisibleCount, setDiscrepancyVisibleCount] = useState(50);
  const [movementsVisibleCount, setMovementsVisibleCount] = useState(50);
  const [transfersVisibleCount, setTransfersVisibleCount] = useState(50);

  // Diagnóstico de integridad: detecta ventas corruptas (total=0 con items),
  // turnos con salario pero sin ventas, y otras inconsistencias.
  useEffect(() => {
    if (transactions.length === 0 && cashSessions.length === 0) return;
    
    // Import dinámico para no bloquear el render inicial
    import('../services/diagnostics/integrityCheck').then(({ diagnoseDataIntegrity, logIntegrityIssues }) => {
      const issues = diagnoseDataIntegrity(transactions, cashSessions, salarySettlements);
      if (issues.length > 0) {
        logIntegrityIssues(issues);
        // Notificar al usuario solo si hay problemas críticos
        const criticalIssues = issues.filter(i => i.severity === 'critical');
        if (criticalIssues.length > 0) {
          store.addNotification(
            `Se detectaron ${criticalIssues.length} problema(s) críticos en los datos. Revisa la consola para más detalles.`,
            'warning'
          );
        }
      }
    }).catch(err => {
      console.warn('[Reports] No se pudo cargar el diagnóstico de integridad:', err);
    });
  }, [transactions.length, cashSessions.length, salarySettlements.length, store.addNotification]);

  const getBaseCurrency = store.getBaseCurrency;

  const {
    currencyByCode,
    userById,
    productById,
    branchById,
    bankCardById,
    userByName,
    baseCurrency,
    totalSales,
    allMovements,
    totalCashIncomes,
    totalCashExpenses,
    bankPaymentsReceived,
    bankOtherDeposits,
    bankSupplierPayments,
    bankOtherWithdrawals,
    totalBankDeposits,
    totalBankWithdrawals,
    totalIncomes,
    totalExpenses,
    netFlow,
    txCount,
    formatMoney,
    getProductName,
  } = useReportsContext({
    transactions,
    cashSessions,
    users,
    branches,
    currencies,
    warranties,
    returns,
    supplierOrders,
    products,
    inventory,
    transfers,
    bankTransactions,
    bankCards,
    customers,
    categories,
    salarySettlements,
    getBaseCurrency,
  });

  const addNotification = store.addNotification;
  const addSalarySettlement = store.addSalarySettlement;
  const updateSalarySettlement = store.updateSalarySettlement;
  const updateCashSession = store.updateCashSession;
  const receiptConfig = store.receiptConfig;

  const handleHideTransactionFromDetail = async (transaction: import('../types').Transaction) => {
    await hideTransactionReport(transaction);
    setSelectedDirectTxModal(null);
  };

  // El detalle del turno se abre guardando el turno elegido (id + instantánea),
  // no solo el id. Así una sincronización que reemplace `cashSessions` entre el
  // clic y el render no puede dejar el modal vacío: siempre hay un registro que
  // mostrar, y el id sigue permitiendo refrescar los datos en vivo.
  const openSessionDetail = (sessionId: string, origin: 'sales' | 'payroll' | 'sessions') => {
    const snapshot = sessionById.get(sessionId) || null;
    if (!snapshot) {
      addNotification('No se pudo abrir el detalle: este turno ya no está disponible en el equipo. Actualiza los reportes e inténtalo de nuevo.', 'warning');
      return;
    }
    setSessionDetailOrigin(origin);
    setExpandedSession({ id: sessionId, snapshot });
  };

  const handleVoidTransaction = (transaction: import('../types').Transaction) => {
    if (!canVoidSales(store.currentUser, transaction.branchId)) {
      addNotification('No tienes permiso para anular ventas en este almacén.', 'warning');
      return;
    }
    setVoidTarget(transaction);
  };

  const confirmVoidTransaction = async (reason: string) => {
    if (!voidTarget || isVoiding) return;
    setIsVoiding(true);
    try {
      const success = await store.deleteTransaction(voidTarget.id, reason);
      if (success) {
        setVoidTarget(null);
        setSelectedDirectTxModal(null);
        addNotification('Venta eliminada. Los productos volvieron a su almacén y los saldos quedaron actualizados.', 'success');
      } else {
        addNotification(
          'La anulación no pudo confirmarse ahora. La operación quedó protegida para reintento si corresponde.',
          'warning',
        );
      }
    } finally {
      setIsVoiding(false);
    }
  };


  const [activeTab, setActiveTab] = useState<'overview' | 'sales' | 'payroll' | 'sessions' | 'discrepancies' | 'movements' | 'transfers'>('overview');
  const [salesViewMode, setSalesViewMode] = useState<'by_shift' | 'all_tickets'>('by_shift');
  // Reports visibility lives in modules/reports/hooks/useReportVisibility:
  // Supabase (sales.metadata.report_visibility) is the source of truth and the
  // local list only mirrors the last known state for offline use.
  const { hiddenReportIds, hideTransactionReport, restoreTransactionReport, setSessionReportVisibility } = useReportVisibility(transactions, addNotification);
  const [transferFromFilter, setTransferFromFilter] = useState<string>('all');
  const [transferToFilter, setTransferToFilter] = useState<string>('all');
  const [transferSearch, setTransferSearch] = useState<string>('');
  const [selectedTransferModal, setSelectedTransferModal] = useState<import('../types').InventoryTransfer | null>(null);
  const [selectedDirectTxModal, setSelectedDirectTxModal] = useState<import('../types').Transaction | null>(null);
  const [voidTarget, setVoidTarget] = useState<import('../types').Transaction | null>(null);
  const [isVoiding, setIsVoiding] = useState(false);
  const [shiftVoidTarget, setShiftVoidTarget] = useState<CashRegisterSession | null>(null);
  const [shiftVoidReason, setShiftVoidReason] = useState('');
  const [isVoidingShift, setIsVoidingShift] = useState(false);
  const [isTogglingShiftVisibility, setIsTogglingShiftVisibility] = useState(false);
  const [discrepancyTypeFilter, setDiscrepancyTypeFilter] = useState<'all' | 'shortage' | 'overage' | 'deducted' | 'pending'>('all');
  const [movementTypeFilter, setMovementTypeFilter] = useState<'all' | 'expense' | 'income'>('all');
  const [movementCurrencyFilter, setMovementCurrencyFilter] = useState<string>('all');
  const [selectedDiscrepancyDetailSession, setSelectedDiscrepancyDetailSession] = useState<CashRegisterSession | null>(null);
  const [expandedSession, setExpandedSession] = useState<{ id: string; snapshot: CashRegisterSession } | null>(null);
  const [sessionDetailOrigin, setSessionDetailOrigin] = useState<'sales' | 'payroll' | 'sessions'>('sales');
  const [sessionFilter, setSessionFilter] = useState<'all' | 'today' | 'yesterday' | 'custom'>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'open' | 'closed' | 'cancelled'>('all');
  const [selectedWorkerFilter, setSelectedWorkerFilter] = useState<string>('all');
  const [selectedFilterDate, setSelectedFilterDate] = useState<string>('');
  const [selectedBranchFilter, setSelectedBranchFilter] = useState<string>('all');


  const [printSessionId, setPrintSessionId] = useState<string | null>(null);
  const [selectedMovementDetail, setSelectedMovementDetail] = useState<{
    id: string;
    sessionId: string;
    turnLabel: string;
    branchId: string;
    branchName: string;
    workerName: string;
    type: 'income' | 'expense';
    amount: number;
    currencyCode: string;
    description: string;
    date: string;
    session: CashRegisterSession;
  } | null>(null);

  // Escape closes the page-level confirmation modal when it is not busy.
  useEffect(() => {
    if (!shiftVoidTarget) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (shiftVoidTarget && !isVoidingShift) {
        setShiftVoidTarget(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [shiftVoidTarget, isVoidingShift]);

  const {
    categoryData,
    hourData,
    filteredTransfers,
    transferStats,
    filteredTransactions,
    salesSummary,
  } = useReportsAnalytics({
    transactions,
    products,
    categories,
    branches,
    users,
    transfers,
    selectedBranchFilter,
    selectedFilterDate,
    sessionFilter,
    selectedWorkerFilter,
    transferFromFilter,
    transferToFilter,
    transferSearch
  });

  const {
    sessionTurnMap,
    sortSessionsByTurn,
    closedSessions,
    filteredSessions,
    reconciledSessions,
    reportableSessions,
    excludedSessions,
  } = useReportsSessions({
    cashSessions,
    transactions,
    userById,
    userByName,
    statusFilter,
    selectedBranchFilter,
    selectedWorkerFilter,
    selectedFilterDate,
    sessionFilter,
  });

  const filteredCashSessions = filteredSessions;

  // Los listados de Reportes se pintan desde `reconciledSessions` (turnos del
  // store + turnos recuperados a partir de sus ventas), no desde el array crudo
  // del store. El detalle debe resolver contra ESA misma fuente: si resuelve
  // contra `store.cashSessions`, un turno recuperado —o cualquier turno que una
  // sincronización en segundo plano quite del store mientras el modal se abre—
  // no se encuentra y el detalle no se muestra.
  const sessionById = useMemo(
    () => new Map(reconciledSessions.map(session => [session.id, session])),
    [reconciledSessions],
  );

  // Un turno oculto sigue siendo el dueño de sus tickets. Si se quita del
  // listado sin decir nada, la suma de las filas queda por debajo del total de
  // ventas y el dueño lee «faltan ventas»: aquí solo se cuenta el dinero, la
  // fila del turno anulado no se pinta.
  const hiddenTurnSummary = useMemo(() => {
    if (excludedSessions.length === 0) return { count: 0, sales: 0 };
    const hiddenIds = new Set(excludedSessions.map(session => String(session.id)));
    let sales = 0;
    for (const transaction of transactions) {
      if (transaction.sessionId && hiddenIds.has(String(transaction.sessionId))) sales += 1;
    }
    return { count: excludedSessions.length, sales };
  }, [excludedSessions, transactions]);

  // Exportar debe respetar el mismo periodo que muestran las pestañas. Las
  // liquidaciones y los movimientos bancarios se exportaban completos y el
  // Excel podía incluir filas de meses ajenos al filtro activo.
  const filteredSalarySettlements = useMemo(() => {
    // Una liquidación acompaña a su turno aunque `settlement.date` (fecha del
    // cierre de nómina) caiga en otro día que la fecha de negocio del turno:
    // si el turno está en el listado filtrado, su liquidación también se
    // exporta; el filtro por fecha solo aplica a las que no tienen turno a la vista.
    const sessionIdsInView = new Set(filteredCashSessions.map(session => String(session.id)));
    return salarySettlements.filter(settlement =>
      (!!settlement.sessionId && sessionIdsInView.has(String(settlement.sessionId))) ||
      matchesReportDateFilter(settlement.date, selectedFilterDate, sessionFilter));
  }, [salarySettlements, filteredCashSessions, selectedFilterDate, sessionFilter]);
  const filteredBankTransactions = useMemo(
    () => bankTransactions.filter(transaction => matchesReportDateFilter(transaction.date, selectedFilterDate, sessionFilter)),
    [bankTransactions, selectedFilterDate, sessionFilter],
  );

  const { payrollList, filteredPayrollList, aggregatedPayrollByWorker } = useReportsPayroll({
    closedSessions,
    allSessions: reconciledSessions,
    salarySettlements,
    transactions,
    userById,
    userByName,
    productById,
    sessionTurnMap,
    selectedBranchFilter,
    selectedWorkerFilter,
    selectedFilterDate,
    sessionFilter,
    companyCompensation,
  });

  // Toggle payment status handler
  const handleTogglePayment = (item: typeof payrollList[0]) => {
    const nextStatus: 'pending' | 'paid' = item.status === 'paid' ? 'pending' : 'paid';
    if (item.settlementId) {
      updateSalarySettlement(item.settlementId, { status: nextStatus });
    } else {
      const newSettlement: import("../types").SalarySettlement = {
        id: crypto.randomUUID(),
        sessionId: item.sessionId,
        userId: item.userId || '',
        userName: item.workerName,
        baseSalary: item.baseSalary,
        commissions: item.commissions,
        discrepancyDeduction: Math.max(0, Number((item as any).discrepancyDeduction) || 0),
        total: item.totalSalary,
        date: item.date,
        status: nextStatus
      };
      addSalarySettlement(newSettlement);
    }
  };

  // Helper de discrepancias con dependencias explícitas para mantener Reports desacoplado.
  const getSessionDiscrepancyInfo = (session: typeof cashSessions[0]) =>
    getSessionDiscrepancyInfoUtil(session, {
      currencies,
      salarySettlements,
      baseCurrency,
      transactions,
      products,
      // Sin la lista conciliada el cuadro de descuadres reimplementa la ventana
      // y reporta dinero que el detalle del turno (con `reconciledSessions`) no ve.
      allSessions: reconciledSessions,
    });

  // Correct a mis-recorded cash movement and recompute the shift discrepancy.
  const handleSaveMovementCorrection = (
    movementId: string,
    patch: { type: 'income' | 'expense'; amount: number; currencyCode: string; description: string },
  ): boolean => {
    const session = selectedMovementDetail
      ? cashSessions.find(s => s.id === selectedMovementDetail.sessionId)
      : undefined;
    if (!session) {
      addNotification('No se encontró el turno del movimiento.', 'error');
      return false;
    }
    const previous = (session.movements || []).find(m => m.id === movementId);
    if (!previous) {
      addNotification('El movimiento ya no existe en el turno.', 'error');
      return false;
    }
    const movements = (session.movements || []).map(m => m.id === movementId ? { ...m, ...patch } : m);
    const entry = `[Corrección ${new Date().toISOString().slice(0, 16).replace('T', ' ')} · ${store.currentUser?.name || 'Administrador'}] ${previous.type === 'income' ? 'Ingreso' : 'Egreso'} #${movementId.slice(0, 8)} corregido de ${formatMoney(previous.amount, previous.currencyCode)} a ${formatMoney(patch.amount, patch.currencyCode)}. Concepto: ${patch.description}`;
    const updates: Partial<CashRegisterSession> = {
      movements,
      auditNotes: [session.auditNotes, entry].filter(Boolean).join('\n'),
    };
    if (session.status === 'closed') {
      const recomputed = getSessionDiscrepancyInfo({
        ...session,
        movements,
        discrepancyDetails: [],
        hasDiscrepancy: false,
        isForcedClose: false,
        auditStatus: 'pending_review',
        auditNotes: '',
      });
      updates.discrepancyDetails = recomputed?.details || [];
      updates.hasDiscrepancy = Boolean(recomputed?.details?.length);
      updates.auditStatus = 'reviewed';
    }
    updateCashSession(session.id, updates);
    addNotification('Movimiento corregido. El descuadre del turno se recalculó con el nuevo importe.', 'success');
    return true;
  };

  const allDiscrepancySessions = useMemo(() => {
    const list: {
      session: typeof cashSessions[0];      info: NonNullable<ReturnType<typeof getSessionDiscrepancyInfo>>;
    }[] = [];

    reportableSessions.forEach(s => {
      const info = getSessionDiscrepancyInfo(s);
      if (info && info.hasDiscrepancy) {
        list.push({ session: s, info });
      }
    });

    return list.sort((a, b) => sortSessionsByTurn(a.session, b.session));
  }, [reportableSessions, transactions, baseCurrency, currencies, salarySettlements, products, sortSessionsByTurn]);

  const filteredDiscrepancySessions = useMemo(() => {
    return allDiscrepancySessions.filter(({ session, info }) => {
      if (selectedBranchFilter !== 'all' && session.branchId !== selectedBranchFilter) {
        return false;
      }
      if (selectedWorkerFilter !== 'all') {
        const workers = new Set(
          [session.userId, session.employeeId || '', ...(session.workingEmployeeIds || [])].filter(Boolean),
        );
        if (!workers.has(selectedWorkerFilter)) return false;
      }
      if (!matchesReportDateFilter(
        session.closingDate || session.closedAt || session.openedAt,
        selectedFilterDate,
        sessionFilter,
      )) return false;

      if (discrepancyTypeFilter === 'shortage') {
        return info.totalShortageBase > 0;
      }
      if (discrepancyTypeFilter === 'overage') {
        return info.totalOverageBase > 0;
      }
      if (discrepancyTypeFilter === 'deducted') {
        return info.deducted;
      }
      if (discrepancyTypeFilter === 'pending') {
        return info.auditStatus === 'pending_review';
      }
      return true;
    });
  }, [allDiscrepancySessions, selectedBranchFilter, selectedWorkerFilter, selectedFilterDate, sessionFilter, discrepancyTypeFilter]);

  const allDetailedMovements = useMemo(
    () => buildDetailedMovements(reportableSessions, sessionTurnMap, branches, users, sortSessionsByTurn),
    [reportableSessions, sessionTurnMap, branches, users, sortSessionsByTurn],
  );

  const filteredDetailedMovements = useMemo(() => {
    const worker = selectedWorkerFilter !== 'all' ? userById.get(selectedWorkerFilter) : undefined;
    return allDetailedMovements.filter(m => {
      if (selectedBranchFilter !== 'all' && m.branchId !== selectedBranchFilter) {
        return false;
      }
      if (worker && m.workerName !== worker.name) {
        return false;
      }
      if (!matchesReportDateFilter(m.date, selectedFilterDate, sessionFilter)) return false;

      if (movementTypeFilter !== 'all' && m.type !== movementTypeFilter) {
        return false;
      }
      if (movementCurrencyFilter !== 'all' && m.currencyCode !== movementCurrencyFilter) {
        return false;
      }
      return true;
    });
  }, [allDetailedMovements, selectedBranchFilter, selectedWorkerFilter, userById, selectedFilterDate, sessionFilter, movementTypeFilter, movementCurrencyFilter]);

  const discrepancyTotals = useMemo(
    () => filteredDiscrepancySessions.reduce(
      (acc, { info }) => ({
        shortage: acc.shortage + info.totalShortageBase,
        overage: acc.overage + info.totalOverageBase,
        forced: acc.forced + (info.isForcedClose ? 1 : 0),
        pending: acc.pending + (info.auditStatus === 'pending_review' ? 1 : 0),
      }),
      { shortage: 0, overage: 0, forced: 0, pending: 0 },
    ),
    [filteredDiscrepancySessions],
  );

  const movementTotals = useMemo(() => {
    const rateByCode = new Map<string, number>(currencies.map(c => [c.code, Number(c.rateToBase) || 1]));
    let income = 0;
    let expense = 0;
    let incomeCount = 0;
    let expenseCount = 0;
    for (const movement of filteredDetailedMovements) {
      const amount = movement.amount * (rateByCode.get(movement.currencyCode) || 1);
      if (movement.type === 'income') {
        income += amount;
        incomeCount += 1;
      } else {
        expense += amount;
        expenseCount += 1;
      }
    }
    return { income, expense, net: income - expense, incomeCount, expenseCount };
  }, [filteredDetailedMovements, currencies]);

  const {
    handlePrintShiftTicket,
    handlePrintDiscrepancyTicket,
    handlePrintCashMovementTicket,
    handlePrintTransferTicket,
  } = useReportsPrinting({
    // Imprimir debe resolver contra la MISMA lista conciliada que pinta el
    // listado de turnos: los turnos «recuperados» a partir de sus ventas no
    // viven en store.cashSessions y antes caían en el camino window.print()
    // sobre una página sin área de impresión (salida en blanco o del sitio).
    cashSessions: reconciledSessions,
    branches,
    users,
    transactions,
    products,
    payrollList,
    sessionTurnMap,
    receiptConfig,
    getProductName: product => getProductName(product as any),
    formatMoney,
    getSessionDiscrepancyInfo,
    addNotification,
    setPrintSessionId,
  });

  const { planCode, source: planSource } = usePlanCode();
  const [showExcelGate, setShowExcelGate] = useState(false);

  useEffect(() => {
    let active = true;
    const hydrateReports = async () => {
      try {
        const { waitForOfflineQueueReady } = await import('../services/offlineQueue');
        await waitForOfflineQueueReady();
        if (!active || (typeof navigator !== 'undefined' && !navigator.onLine)) return;
        // Reportes ya no descarga todo el historial: arranque acotado y el
        // resto se pagina bajo demanda con «Ver historial».
        await store.bootstrapCloudData?.({});
      } catch (error) {
        if (active) console.warn('[Reports] No se pudo actualizar el informe desde Supabase:', error);
      }
    };
    void hydrateReports();
    return () => { active = false; };
  }, [store.bootstrapCloudData]);

  // Paginador de historial: nunca carga todo de golpe, funciona con caché local.
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyHasMore, setHistoryHasMore] = useState(true);
  const [isOffline, setIsOffline] = useState(() => typeof navigator !== 'undefined' && navigator.onLine === false);

  useEffect(() => {
    const update = () => setIsOffline(typeof navigator !== 'undefined' && navigator.onLine === false);
    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);

  const handleLoadOlderHistory = useCallback(async () => {
    if (historyLoading || !historyHasMore) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      store.addNotification('Sin conexión: se muestran las ventas ya guardadas en este equipo.', 'warning');
      return;
    }
    const loadPage = store.loadOlderSalesHistory;
    if (!loadPage) return;
    setHistoryLoading(true);
    try {
      const result = await loadPage({ limit: 100 });
      setHistoryHasMore(result.hasMore);
      if (result.added === 0) {
        store.addNotification('No hay más ventas anteriores en este equipo.', 'info');
      }
    } catch (error) {
      store.addNotification(error instanceof Error ? error.message : 'No se pudo cargar el historial.', 'error');
    } finally {
      setHistoryLoading(false);
    }
  }, [historyLoading, historyHasMore, store.loadOlderSalesHistory, store.addNotification]);
  // La puerta de pago solo se aplica con un plan conocido que no incluya Excel.
  // Mientras el plan no se pueda determinar la descarga sigue disponible: los
  // datos ya están en la sección y el libro se genera en el dispositivo. Un
  // cliente de Ciudadela no puede perder su Excel por una sesión caducada.
  const excelGate = decidePlanFeature({ planCode, source: planSource }, "excel_exports");
  const canExcelExport = excelGate.granted || excelGate.pending;
  useEffect(() => {
    if (canExcelExport) setShowExcelGate(false);
  }, [canExcelExport]);

  // State for Excel Export Menu
  const getExportData = (): ExcelExportData => {
    let dateFilterLabel = 'Todo el historial';
    if (selectedFilterDate) dateFilterLabel = `Fecha específica: ${selectedFilterDate}`;
    else if (sessionFilter === 'today') dateFilterLabel = `Hoy: ${getLocalDateYMD(new Date().toISOString())}`;
    else if (sessionFilter === 'yesterday') {
      // La etiqueta del Excel debe coincidir con el día cubano usado por el filtro.
      const yesterdayYMD = getLocalDateYMD(new Date(Date.now() - 86400000).toISOString());
      dateFilterLabel = `Ayer: ${yesterdayYMD}`;
    }
    const visibleTransactions = filteredTransactions.filter(tx => !hiddenReportIds.includes(tx.id));
    const visibleIds = new Set(visibleTransactions.map(tx => tx.id));
    return { businessName: receiptConfig?.businessName || 'PALMYRA', transactions: visibleTransactions, allTransactions: transactions, cashSessions: filteredCashSessions, allSessions: reconciledSessions, salarySettlements: filteredSalarySettlements, products, categories, currencies, branches, users, customers, bankTransactions: filteredBankTransactions, bankCards, inventory, transfers: filteredTransfers, returns: returns.filter(r => visibleIds.has(r.transactionId)), warranties: warranties.filter(w => visibleIds.has(w.transactionId)), baseCurrency, dateFilterLabel, companyCompensation };
  };

  const { exportMenuRef, showExportMenu, setShowExportMenu, exportSuccess, isExporting, handleExportFullExcel, handleExportSectionExcel } = useReportsExport(getExportData, addNotification);

  // Find printable shift data — same reconciled source as the visible lists,
  // so imprimir un turno recuperado también pinta su área de impresión.
  const printSession = printSessionId ? (sessionById.get(printSessionId) || cashSessions.find(s => s.id === printSessionId) || null) : null;
  const printPayrollItem = printSession ? payrollList.find(p => p.sessionId === printSession.id) : null;
  const printBranch = printSession ? branches.find(b => b.id === printSession.branchId) : null;
  // Resolución del turno abierto: datos en vivo si el turno sigue en la lista
  // conciliada; si la sincronización lo reemplazó, se conserva la instantánea
  // del clic para que el modal nunca quede vacío.
  const expandedSessionRecord = expandedSession
    ? sessionById.get(expandedSession.id) || expandedSession.snapshot
    : null;

  const expandedSessionTickets = useMemo(
    () => (expandedSessionRecord ? getCompletedTransactionsForSession(expandedSessionRecord, transactions, reconciledSessions) : []),
    [expandedSessionRecord, transactions, reconciledSessions],
  );
  const expandedSessionHidden = expandedSessionTickets.length > 0 &&
    expandedSessionTickets.every(tx => hiddenReportIds.includes(tx.id));
  const shiftActionsAvailable = sessionDetailOrigin !== 'payroll';

  const handleToggleSessionVisibility = async () => {
    if (!expandedSessionRecord || isTogglingShiftVisibility) return;
    setIsTogglingShiftVisibility(true);
    try {
      await setSessionReportVisibility(expandedSessionTickets, !expandedSessionHidden);
    } finally {
      setIsTogglingShiftVisibility(false);
    }
  };

  const handleRequestVoidShift = () => {
    if (!expandedSessionRecord) return;
    if (!canVoidSales(store.currentUser, expandedSessionRecord.branchId)) {
      addNotification('No tienes permiso para eliminar turnos en este almacén.', 'warning');
      return;
    }
    setShiftVoidReason('');
    setShiftVoidTarget(expandedSessionRecord);
  };

  const confirmVoidShift = async () => {
    if (!shiftVoidTarget || isVoidingShift) return;
    if (shiftVoidReason.trim().length < 3) {
      addNotification('Escribe un motivo de al menos 3 caracteres para eliminar el turno.', 'warning');
      return;
    }
    setIsVoidingShift(true);
    try {
      const ok = await store.cancelSession(shiftVoidTarget.id, shiftVoidReason.trim());
      if (ok) {
        setShiftVoidTarget(null);
        setShiftVoidReason('');
        setExpandedSession(current => (current?.id === shiftVoidTarget.id ? null : current));
      }
    } finally {
      setIsVoidingShift(false);
    }
  };

  // Los modales de detalle diferidos muestran su carga: con `fallback={null}`
  // un clic en «Detalle» parecía no hacer nada hasta que llegaba el fragmento.
  const detailModalFallback = (
    <div
      className="palmyra-overlay z-[var(--z-confirm)] flex items-center justify-center p-4"
      role="status"
      aria-live="polite"
    >
      <span className="inline-flex items-center gap-2 rounded-xl border border-base bg-secondary px-4 py-2.5 text-[11px] font-black uppercase tracking-wider text-secondary shadow-lg">
        <Loader2 size={14} className="animate-spin" aria-hidden="true" />
        Cargando detalle…
      </span>
    </div>
  );

  return (
    <div className="reportes-page space-y-3 sm:space-y-4 animate-in fade-in duration-300 w-full min-w-0 max-w-[1400px] mx-auto pb-12 overflow-x-hidden">
      {showExcelGate && !canExcelExport && (
        <div className="mb-2">
          <PlanFeatureGate feature="excel_exports" title="Descargas de reportes en Excel" description="Descarga reportes completos y por secciones en formato Microsoft Excel para análisis y control externo. Disponible desde Ciudadela." highlights={[
            "Reportes completos y por secciones en Excel",
            "Archivos listos para análisis externo",
            "Compatible con Microsoft Excel"
          ]} />
        </div>
      )}

      {/* Header */}
      <header className="flex items-center justify-between gap-3 bg-secondary p-2.5 sm:p-3 rounded-2xl shadow-sm border border-base">
        <div className="px-1 sm:px-2 min-w-0">
          <h2 data-palmi-content="reports" className="text-sm sm:text-base font-black text-primary tracking-tight flex items-center gap-2 uppercase truncate">
            Reportes
            <InfoTooltip text="Panel integral de reportes comerciales, registro de ventas por turno, nómina y liquidación diaria del personal." position="bottom" />
          </h2>
          <p className="text-[8px] font-black text-muted uppercase tracking-[0.2em] mt-0.5 truncate">Control Financiero</p>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <ReportsHistoryPager
            loadedCount={transactions.length}
            isLoading={historyLoading}
            hasMore={historyHasMore}
            offline={isOffline}
            onLoadMore={handleLoadOlderHistory}
          />

        {/* Excel Export Menu */}
        <div className="relative shrink-0" ref={exportMenuRef}>
            <div className="flex items-center h-9 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white shadow-sm shadow-emerald-200 transition-all">
              <button
                type="button"
                onClick={() => canExcelExport ? handleExportFullExcel() : setShowExcelGate(true)}
                disabled={isExporting}
                className="btn-compact !bg-transparent !shadow-none hover:!bg-emerald-700 active:scale-95 text-white disabled:opacity-70 disabled:cursor-wait"
                title={canExcelExport
                  ? exportSuccess
                    ? 'El archivo ya está en tu carpeta Descargas. Presiona para descargar otro.'
                    : 'Exportar todo el reporte completo a Excel (.xlsx) con tablas estructuradas'
                  : 'Las descargas en Excel están disponibles desde Ciudadela'}
              >
                {exportSuccess ? <Check className="w-3.5 h-3.5" /> : <FileSpreadsheet className="w-3.5 h-3.5" />}
                {/* Solo se deshabilita mientras se genera el libro: un plan sin
                    resolver nunca pinta el botón como bloqueado. El «Descargado ✓»
                    dura 4 s y el botón sigue reclicable. */}
                <span>{exportSuccess ? 'Descargado ✓' : isExporting ? 'Generando…' : 'Excel'}</span>
              </button>
              <button
                type="button"
                onClick={() => canExcelExport ? setShowExportMenu(!showExportMenu) : setShowExcelGate(true)}
                disabled={isExporting}
                className="px-1.5 py-1.5 border-l border-emerald-500/60 hover:bg-emerald-800 rounded-r-xl transition-colors disabled:opacity-70 disabled:cursor-wait"
                title="Opciones de exportación por sección"
              >
                <ChevronDown className={cn("w-3.5 h-3.5 transition-transform", showExportMenu && "rotate-180")} />
              </button>
            </div>

            {showExportMenu && (
              <div className="palmyra-popover absolute right-0 top-full z-[var(--z-dropdown)] mt-1.5 w-72 p-2 animate-in zoom-in-95">
                <div className="px-2.5 py-1.5 border-b border-subtle mb-1.5">
                  <p className="text-[9px] font-black uppercase tracking-widest text-muted">Exportar a Excel (.xlsx)</p>
                  <p className="text-[10px] font-bold text-primary">Elige el alcance de la descarga</p>
                </div>

                <button
                  type="button"
                  onClick={handleExportFullExcel}
                  className="w-full text-left px-2.5 py-2 rounded-xl text-[10px] font-black text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/30 hover:bg-emerald-100 dark:hover:bg-emerald-950/50 transition-colors flex items-center justify-between mb-1.5"
                >
                  <span className="flex items-center gap-2">
                    <FileSpreadsheet className="w-4 h-4 text-emerald-600 dark:text-emerald-500" />
                    <span>Reporte completo (todas las hojas)</span>
                  </span>
                  <span className="text-[8px] bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-200 font-bold px-1.5 py-0.5 rounded">Todo</span>
                </button>

                <p className="px-1 pb-1 text-[8px] font-black uppercase tracking-wider text-muted">Solo una sección</p>
                <div className="grid grid-cols-2 gap-1">
                  {[
                    { key: 'sales', label: 'Ventas', icon: TrendingUp, tone: 'text-violet-600' },
                    { key: 'sessions', label: 'Cajas', icon: History, tone: 'text-amber-600' },
                    { key: 'payroll', label: 'Nómina', icon: Calculator, tone: 'text-blue-600' },
                    { key: 'products', label: 'Inventario', icon: Package, tone: 'text-teal-600' },
                    { key: 'summary', label: 'Resumen', icon: DollarSign, tone: 'text-emerald-600' },
                    { key: 'banks', label: 'Cuentas', icon: ArrowDownRight, tone: 'text-purple-600' },
                    { key: 'returns', label: 'Devoluciones', icon: Clock, tone: 'text-red-600' },
                    { key: 'discrepancies', label: 'Descuadres', icon: AlertTriangle, tone: 'text-red-600' },
                    { key: 'movements', label: 'Movimientos', icon: ArrowDownRight, tone: 'text-slate-700 dark:text-slate-300' },
                    { key: 'transfers', label: 'Traslados', icon: ArrowLeftRight, tone: 'text-blue-600' },
                  ].map(({ key, label, icon: Icon, tone }) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => handleExportSectionExcel(key as Parameters<typeof handleExportSectionExcel>[0])}
                      className="w-full text-left px-2 py-1.5 rounded-lg text-[9px] font-bold text-primary hover:bg-subtle transition-colors flex items-center gap-1.5"
                    >
                      <Icon className={cn("w-3.5 h-3.5 shrink-0", tone)} />
                      <span className="truncate">{label}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Navigation Tabs - Dedicated full-width horizontal segmented bar */}
      <div className="rounded-2xl border border-base bg-secondary p-1 shadow-xs">
        <div className="flex snap-x gap-1.5 overflow-x-auto p-0.5 custom-scrollbar sm:min-w-max sm:items-center sm:overflow-visible">
          {[
            { id: 'overview', label: 'Resumen', icon: BarChart3 },
            { id: 'sales', label: 'Ventas', icon: TrendingUp, badge: filteredTransactions.length, badgeClass: '' },
            { id: 'payroll', label: 'Nómina', icon: Calculator },
            { id: 'sessions', label: 'Cajas', icon: History, badge: filteredCashSessions.length, badgeClass: '' },
            { 
              id: 'discrepancies', 
              label: 'Descuadres', 
              icon: AlertTriangle, 
              badge: allDiscrepancySessions.length,
              badgeClass: 'palmyra-badge-danger'
            },
            { 
              id: 'movements', 
              label: 'Movimientos', 
              icon: ArrowDownRight, 
              badge: allDetailedMovements.length,
              badgeClass: 'palmyra-badge-info'
            },
            { 
              id: 'transfers', 
              label: 'Transferencias', 
              icon: ArrowLeftRight, 
              badge: filteredTransfers.length,
              badgeClass: 'palmyra-badge-info'
            },
          ].map(tab => {
            const Icon = tab.icon;
            return (
              <button 
                key={tab.id} 
                onClick={() => setActiveTab(tab.id as any)} 
                className={cn(
                  "btn-compact h-10 shrink-0 snap-start whitespace-nowrap !px-2.5 !text-[10px] font-black min-[420px]:!text-[11px] sm:h-8 sm:w-auto",
                  activeTab === tab.id 
                    ? "bg-[var(--primary)] text-[var(--primary-fg)] shadow-md" 
                    : "bg-subtle text-secondary hover:text-primary hover:bg-slate-200 dark:hover:bg-slate-800 border-none"
                )}
              >
                <Icon className="w-3 h-3 shrink-0" />
                {tab.label}
                {tab.badge !== undefined && tab.badge > 0 && (
                  <span
                    className={cn("palmyra-badge ml-1 shrink-0 tabular-nums", tab.badgeClass)}
                    style={activeTab === tab.id ? { background: 'rgba(255,255,255,0.35)' } : undefined}
                  >
                    {tab.badge > 99 ? '99+' : tab.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      <ReportsFilters
        branches={branches} users={users}
        branch={selectedBranchFilter} onBranch={setSelectedBranchFilter}
        worker={selectedWorkerFilter} onWorker={setSelectedWorkerFilter}
        period={sessionFilter} onPeriod={setSessionFilter}
        date={selectedFilterDate} onDate={setSelectedFilterDate}
        status={statusFilter} onStatus={setStatusFilter}
        showStatus={activeTab === 'sessions' || (activeTab === 'sales' && salesViewMode === 'by_shift')}
      />
      {activeTab === 'overview' && (
        <ReportsOverview
          summary={salesSummary}
          formatMoney={formatMoney}
          charts={(
            <Suspense fallback={null}>
              <ReportsCharts hourData={hourData} categoryData={categoryData} formatMoney={formatMoney} />
            </Suspense>
          )}
          onOpenSales={() => { setSalesViewMode('all_tickets'); setActiveTab('sales'); }}
          onOpenTransaction={setSelectedDirectTxModal}
        />
      )}

      {activeTab === "sales" && (
        <ReportsSalesTab
          sessions={filteredSessions}
          allSessions={reconciledSessions}
          transactions={filteredTransactions}
          allTransactions={transactions}
          payroll={filteredPayrollList}
          users={users}
          branches={branches}
          sessionTurnMap={sessionTurnMap}
          salesViewMode={salesViewMode}
          setSalesViewMode={setSalesViewMode}
          formatMoney={formatMoney}
          onOpenSessionDetail={sessionId => openSessionDetail(sessionId, 'sales')}
          onPrintShiftTicket={handlePrintShiftTicket}
          onOpenTransactionDetail={setSelectedDirectTxModal}
          onVoidTransaction={handleVoidTransaction}
          hiddenReportIds={hiddenReportIds}
          onHideTransactionReport={hideTransactionReport}
          onRestoreTransactionReport={restoreTransactionReport}
        />
      )}

      {/* TAB 2: NÓMINA Y LIQUIDACIÓN DIARIA */}
      {activeTab === 'payroll' && (
        <ReportsPayrollTab
          payroll={filteredPayrollList}
          aggregatedByWorker={aggregatedPayrollByWorker}
          branches={branches}
          formatMoney={formatMoney}
          onTogglePayment={handleTogglePayment}
          onOpenSession={sessionId => openSessionDetail(sessionId, 'payroll')}
          onPrintShiftTicket={handlePrintShiftTicket}
        />
      )}

      {/* TAB 3: HISTORIAL DE CAJAS */}
      {activeTab === 'sessions' && (
        <div className="space-y-3 animate-in fade-in duration-200">
          <ReportsStatBubbles
            items={[
              { label: 'Turnos visibles', value: String(filteredCashSessions.length), hint: 'Según los filtros actuales', icon: History, tone: 'violet' },
              { label: 'Turnos abiertos', value: String(filteredCashSessions.filter(s => s.status === 'open').length), hint: 'En operación ahora', icon: Clock, tone: 'emerald' },
              { label: 'Turnos cerrados', value: String(filteredCashSessions.filter(s => s.status === 'closed').length), hint: 'Listos para revisión', icon: CheckCircle2, tone: 'blue' },
              { label: 'Con diferencia', value: String(filteredCashSessions.filter(s => getSessionDiscrepancyInfo(s)?.hasDiscrepancy).length), hint: 'Requieren auditoría', icon: AlertTriangle, tone: 'amber' },
            ]}
          />

          {hiddenTurnSummary.count > 0 && (
            <p className="px-1 text-[11px] font-bold leading-snug text-muted">
              {hiddenTurnSummary.count} {hiddenTurnSummary.count === 1 ? 'turno anulado o eliminado queda' : 'turnos anulados o eliminados quedan'} fuera de esta lista
              {hiddenTurnSummary.sales > 0
                ? `; sus ${hiddenTurnSummary.sales} ${hiddenTurnSummary.sales === 1 ? 'venta sigue' : 'ventas siguen'} contabilizadas en el total de ventas.`
                : '.'}
            </p>
          )}

          <div className="overflow-hidden rounded-2xl border border-base bg-secondary">
            <ul className="divide-y divide-base">
              {filteredCashSessions.slice(0, sessionsVisibleCount).map(session => {
                const branch = branches.find(b => b.id === session.branchId);
                const worker = findSessionEmployeeUser(session, users)?.name || session.workerName || 'Cajero';
                const initials = (worker.match(/\b\w/g) || []).slice(0, 2).join('').toUpperCase() || 'CA';
                const info = getSessionDiscrepancyInfo(session);
                const hasShortage = (info?.totalShortageBase || 0) > 0.01;
                const hasOverage = (info?.totalOverageBase || 0) > 0.01;
                const fmtWhen = (value: string | Date) => new Date(value).toLocaleString('es-CU', { timeZone: 'America/Havana', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
                const whenLabel = `${branch?.name || 'Sucursal principal'} · ${fmtWhen(session.openedAt)}${session.closedAt ? ` → cierre ${fmtWhen(session.closedAt)}` : ' · abierta'}`;
                return (
                  <li key={session.id} className="flex flex-col gap-2 px-3 py-2.5 transition-colors hover:bg-subtle/60 sm:flex-row sm:items-center sm:gap-3">
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-violet-600 to-indigo-600 text-[11px] font-black text-white">{initials}</span>
                      <div className="min-w-0">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <p className="truncate text-[13px] font-black text-primary" title={worker}>{worker}</p>
                          <span className="shrink-0 rounded-md border border-base bg-subtle px-1.5 py-0.5 text-[11px] font-black text-secondary">
                            {getSessionTurnLabel(session, sessionTurnMap)}
                          </span>
                          <span className={cn(
                            'palmyra-pill shrink-0',
                            session.status === 'open'
                              ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                              : session.status === 'cancelled'
                                ? 'bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-300'
                                : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200',
                          )}>
                            {session.status === 'open' ? 'Abierta' : session.status === 'cancelled' ? 'Cancelada' : 'Cerrada'}
                          </span>
                        </div>
                        <p className="truncate text-[12px] font-bold text-muted" title={whenLabel}>{whenLabel}</p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0 sm:justify-end">
                      <span className="rounded-lg border border-base bg-subtle px-2 py-0.5 text-[11px] font-bold text-secondary">
                        Fondo {formatMoney(session.openingBalance)}
                      </span>
                      {hasShortage ? (
                        <span className="palmyra-pill bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-300">
                          <ArrowDownRight size={12} aria-hidden="true" /> Faltante {formatMoney(info?.totalShortageBase || 0)}
                        </span>
                      ) : hasOverage ? (
                        <span className="palmyra-pill bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
                          <ArrowUpRight size={12} aria-hidden="true" /> Sobrante {formatMoney(info?.totalOverageBase || 0)}
                        </span>
                      ) : (
                        <span className="palmyra-pill bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                          Sin diferencia
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => openSessionDetail(session.id, 'sessions')}
                        className="inline-flex min-h-9 items-center justify-center gap-1 rounded-lg bg-gradient-to-r from-violet-600 to-indigo-600 px-2.5 py-1.5 text-[11px] font-black uppercase text-white shadow-sm transition-all hover:shadow-md"
                        style={{ letterSpacing: '0.06em' }}
                      >
                        <Eye size={13} aria-hidden="true" /> Detalle
                      </button>
                      {session.status === 'closed' && (
                        <button
                          type="button"
                          onClick={() => handlePrintShiftTicket(session.id)}
                          aria-label="Imprimir ticket de cierre"
                          className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-base bg-secondary text-primary transition-colors hover:bg-subtle"
                        >
                          <Printer size={15} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            {filteredCashSessions.length > sessionsVisibleCount && (
              <div className="p-3 border-t border-base flex justify-center">
                <button onClick={() => setSessionsVisibleCount(c => c + 50)} className="px-6 py-2 bg-indigo-600 text-white rounded-xl text-[10px] font-black uppercase tracking-widest hover:bg-indigo-700 transition-all shadow-md active:scale-95">
                  Cargar más ({filteredCashSessions.length - sessionsVisibleCount} restantes)
                </button>
              </div>
            )}
          </div>

          {filteredCashSessions.length === 0 && (
            <div className="rounded-2xl border border-dashed border-base bg-secondary px-4 py-10 text-center">
              <p className="font-black uppercase text-muted" style={{ fontSize: 12 }}>No hay turnos para el filtro seleccionado.</p>
            </div>
          )}
        </div>
      )}

      {/* TAB: DESCUADRES Y CIERRES FORZADOS */}
      {activeTab === 'discrepancies' && (
        <div className="space-y-3 animate-in fade-in duration-200">
          <ReportsStatBubbles
            items={[
              { label: 'Turnos con descuadre', value: String(filteredDiscrepancySessions.length), hint: `${discrepancyTotals.forced} con cierre forzado`, icon: AlertTriangle, tone: 'violet' },
              { label: 'Dinero faltante', value: formatMoney(discrepancyTotals.shortage), hint: 'Declarado por debajo de lo esperado', icon: ArrowDownRight, tone: 'red' },
              { label: 'Dinero sobrante', value: formatMoney(discrepancyTotals.overage), hint: 'Declarado por encima de lo esperado', icon: ArrowUpRight, tone: 'emerald' },
              { label: 'Pendientes de revisión', value: String(discrepancyTotals.pending), hint: 'Sin causa documentada', icon: Clock, tone: 'amber' },
            ]}
          />

          <div className="flex flex-col gap-2 rounded-2xl border border-base bg-secondary p-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Filtrar descuadres">
              {[
                { id: 'all', label: `Todos ${allDiscrepancySessions.length}` },
                { id: 'shortage', label: 'Faltantes' },
                { id: 'overage', label: 'Sobrantes' },
                { id: 'deducted', label: 'Con descuento' },
                { id: 'pending', label: 'Pendientes' },
              ].map(filter => (
                <button
                  key={filter.id}
                  type="button"
                  role="tab"
                  aria-selected={discrepancyTypeFilter === filter.id}
                  onClick={() => setDiscrepancyTypeFilter(filter.id as any)}
                  className={cn(
                    'inline-flex min-h-9 items-center rounded-lg px-3 py-1.5 font-black uppercase tracking-wide transition-colors',
                    discrepancyTypeFilter === filter.id
                      ? 'bg-[var(--primary)] text-[var(--primary-fg)] shadow-sm'
                      : 'bg-subtle text-secondary hover:text-primary',
                  )}
                  style={{ fontSize: 11 }}
                >
                  {filter.label}
                </button>
              ))}
            </div>
            <p className="font-bold text-muted" style={{ fontSize: 12 }}>
              Faltante = se declaró menos de lo esperado · Sobrante = se declaró de más
            </p>
          </div>

          <div className="overflow-hidden rounded-2xl border border-base bg-secondary">
            <ul className="divide-y divide-base">
              {filteredDiscrepancySessions.slice(0, discrepancyVisibleCount).map(({ session, info }) => {
                const branch = branches.find(b => b.id === session.branchId);
                const worker = findSessionEmployeeUser(session, users)?.name || session.workerName || 'Cajero';
                const initials = (worker.match(/\b\w/g) || []).slice(0, 2).join('').toUpperCase() || 'CA';
                const turnLabel = getSessionTurnLabel(session, sessionTurnMap);
                const dateObj = new Date(session.closingDate || session.closedAt || session.openedAt);
                const whenLabel = `${branch?.name || 'Sucursal principal'} · ${dateObj.toLocaleDateString('es-CU', { timeZone: 'America/Havana', day: '2-digit', month: 'short', year: 'numeric' })} ${dateObj.toLocaleTimeString('es-CU', { timeZone: 'America/Havana', hour: '2-digit', minute: '2-digit' })}`;
                return (
                  <li key={session.id} className="flex flex-col gap-2 px-3 py-2.5 transition-colors hover:bg-subtle/60 sm:flex-row sm:items-center sm:gap-3">
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-violet-600 to-indigo-600 text-[11px] font-black text-white">{initials}</span>
                      <div className="min-w-0">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <p className="truncate text-[13px] font-black text-primary" title={worker}>{worker}</p>
                          <span className="shrink-0 rounded-md border border-base bg-subtle px-1.5 py-0.5 text-[11px] font-black text-secondary">{turnLabel}</span>
                          {info.isForcedClose && (
                            <span className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-red-200 bg-red-50 px-1.5 py-0.5 text-[11px] font-black uppercase text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
                              <AlertTriangle size={11} aria-hidden="true" /> Forzado
                            </span>
                          )}
                        </div>
                        <p className="truncate text-[12px] font-bold text-muted" title={whenLabel}>{whenLabel}</p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0 sm:justify-end">
                      {info.totalShortageBase > 0 && (
                        <span className="palmyra-pill bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-300">
                          −{formatMoney(info.totalShortageBase)}
                        </span>
                      )}
                      {info.totalOverageBase > 0 && (
                        <span className="palmyra-pill bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
                          +{formatMoney(info.totalOverageBase)}
                        </span>
                      )}
                      {info.deducted && (
                        <span className="palmyra-pill bg-subtle text-secondary" title="Descuento aplicado al salario">
                          Salario −{formatMoney(info.deductionAmount)}
                        </span>
                      )}
                      {info.auditStatus === 'resolved' ? (
                        <span className="palmyra-pill bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
                          <CheckCircle2 size={12} aria-hidden="true" /> Conciliado
                        </span>
                      ) : info.auditStatus === 'reviewed' ? (
                        <span className="palmyra-pill bg-blue-100 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300">
                          <Eye size={12} aria-hidden="true" /> Auditado
                        </span>
                      ) : (
                        <span className="palmyra-pill bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300">
                          <Clock size={12} aria-hidden="true" /> Pendiente
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => setSelectedDiscrepancyDetailSession(session)}
                        className="inline-flex min-h-9 items-center justify-center gap-1 rounded-lg bg-gradient-to-r from-violet-600 to-indigo-600 px-2.5 py-1.5 text-[11px] font-black uppercase text-white shadow-sm transition-all hover:shadow-md"
                        style={{ letterSpacing: '0.06em' }}
                      >
                        <Eye size={13} aria-hidden="true" /> Revisar
                      </button>
                      <button
                        type="button"
                        onClick={() => handlePrintDiscrepancyTicket(session)}
                        aria-label="Imprimir comprobante de descuadre"
                        className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-base bg-secondary text-primary transition-colors hover:bg-subtle"
                      >
                        <Printer size={15} aria-hidden="true" />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
            {filteredDiscrepancySessions.length > discrepancyVisibleCount && (
              <div className="p-3 border-t border-base flex justify-center">
                <button onClick={() => setDiscrepancyVisibleCount(c => c + 50)} className="px-6 py-2 bg-indigo-600 text-white rounded-xl text-[10px] font-black uppercase tracking-widest hover:bg-indigo-700 transition-all shadow-md active:scale-95">
                  Cargar más ({filteredDiscrepancySessions.length - discrepancyVisibleCount} restantes)
                </button>
              </div>
            )}
          </div>

          {filteredDiscrepancySessions.length === 0 && (
            <div className="rounded-2xl border border-dashed border-base bg-secondary px-4 py-10 text-center">
              <p className="font-black uppercase text-muted" style={{ fontSize: 12 }}>
                No hay turnos con descuadre para el filtro seleccionado.
              </p>
            </div>
          )}
        </div>
      )}

      {/* TAB: MOVIMIENTOS DE CAJA (EGRESOS E INGRESOS DEL POS) */}
      {activeTab === 'movements' && (
        <div className="space-y-4 animate-in fade-in duration-200">
          {/* Top KPI Cards for Movements */}
          <ReportsStatBubbles
            items={[
              { label: 'Total egresos (gastos)', value: `-${formatMoney(movementTotals.expense)}`, hint: `${movementTotals.expenseCount} salidas registradas`, icon: ArrowDownRight, tone: 'red' },
              { label: 'Total ingresos (entradas)', value: `+${formatMoney(movementTotals.income)}`, hint: `${movementTotals.incomeCount} entradas registradas`, icon: ArrowUpRight, tone: 'emerald' },
              { label: 'Flujo neto en caja', value: `${movementTotals.net >= 0 ? '+' : ''}${formatMoney(movementTotals.net)}`, hint: 'Ingresos menos egresos', icon: ArrowLeftRight, tone: movementTotals.net >= 0 ? 'violet' : 'red' },
              { label: 'Operaciones totales', value: String(filteredDetailedMovements.length), hint: 'Comprobantes de caja', icon: History, tone: 'slate' },
            ]}
          />

          {/* Subfilters bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 bg-secondary rounded-2xl border border-base">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-[9px] font-black uppercase text-muted tracking-wider mr-1">Filtrar por tipo:</span>
              {[
                { id: 'all', label: `Todos (${allDetailedMovements.length})` },
                { id: 'expense', label: 'Solo egresos (gastos)' },
                { id: 'income', label: 'Solo ingresos (entradas)' }
              ].map(f => (
                <button
                  key={f.id}
                  onClick={() => setMovementTypeFilter(f.id as any)}
                  className={cn(
                    "min-h-11 sm:min-h-0 px-2.5 py-1 rounded-lg text-[10px] font-black uppercase tracking-wider transition-all cursor-pointer",
                    movementTypeFilter === f.id
                      ? "bg-[var(--primary)] text-[var(--primary-fg)] shadow-xs"
                      : "bg-subtle text-secondary hover:text-primary"
                  )}
                >
                  {f.label}
                </button>
              ))}

              <div className="w-px h-4 bg-base mx-1 hidden sm:block" />

              <select
                value={movementCurrencyFilter}
                onChange={(e) => setMovementCurrencyFilter(e.target.value)}
                aria-label="Filtrar movimientos por moneda"
                className="min-h-11 px-2.5 py-1 bg-subtle border border-base rounded-lg text-[10px] font-black uppercase text-primary outline-none focus-visible:ring-2 focus-visible:ring-violet-500 cursor-pointer sm:min-h-0"
              >
                <option value="all">Todas las Monedas</option>
                {currencies.map(c => (
                  <option key={c.code} value={c.code}>{c.code}</option>
                ))}
              </select>
            </div>

            <div className="text-[9px] font-bold text-muted">
              Mostrando {filteredDetailedMovements.length} movimientos
            </div>
          </div>

          {/* Movements Table */}
          <div className="bg-secondary rounded-2xl shadow-xs border border-base overflow-hidden">
            <div className="hidden md:block overflow-x-auto">
              <table aria-label="Movimientos detallados de caja" className="w-full min-w-[720px] text-left border-collapse">
                <thead>
                  <tr className="bg-subtle border-b border-base text-[8px] font-black text-muted uppercase tracking-[0.15em]">
                    <th scope="col" className="px-3 py-2.5">Fecha y Hora</th>
                    <th scope="col" className="px-3 py-2.5">Turno</th>
                    <th scope="col" className="px-3 py-2.5">Cajero / Sucursal</th>
                    <th scope="col" className="px-3 py-2.5 text-center">Tipo de Movimiento</th>
                    <th scope="col" className="px-3 py-2.5">Concepto / Descripción</th>
                    <th scope="col" className="px-3 py-2.5 text-right">Importe Moneda</th>
                    <th scope="col" className="px-3 py-2.5 text-right">Equivalente {baseCurrency.code}</th>
                    <th scope="col" className="px-3 py-2.5 text-center">Detalle / Vale</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-base text-sm">
                  {filteredDetailedMovements.slice(0, movementsVisibleCount).map((m) => {
                    const dateObj = new Date(m.date);
                    const curr = currencies.find(c => c.code === m.currencyCode);
                    const rate = curr?.rateToBase || 1;
                    const cupAmount = m.amount * rate;

                    return (
                      <tr key={m.id} className="hover:bg-subtle/50 transition-colors">
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <div className="text-[10px] font-bold text-primary">
                            {dateObj.toLocaleDateString('es-CU', { timeZone: 'America/Havana', day: '2-digit', month: '2-digit', year: 'numeric' })}
                          </div>
                          <div className="text-[8px] font-mono text-muted">
                            {dateObj.toLocaleTimeString('es-CU', { timeZone: 'America/Havana', hour: '2-digit', minute: '2-digit' })}
                          </div>
                        </td>

                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <span className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-black bg-subtle text-secondary border border-base tracking-wider">
                            {m.turnLabel}
                          </span>
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <div className="flex items-center gap-1.5">
                            <span className="text-[11px] font-black text-primary uppercase">
                              {m.workerName}
                            </span>
                            <span className="text-[8px] font-bold text-muted uppercase bg-subtle px-1.5 py-0.5 rounded border border-base">
                              {m.branchName}
                            </span>
                          </div>
                        </td>

                        <td className="px-3 py-2.5 text-center whitespace-nowrap">
                          <span
                            className={cn(
                              "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[8px] font-black uppercase tracking-wider border",
                              m.type === 'income'
                                ? "bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-400 border-emerald-200"
                                : "bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-400 border-red-200"
                            )}
                          >
                            {m.type === 'income' ? <ArrowUpRight className="w-2.5 h-2.5" /> : <ArrowDownRight className="w-2.5 h-2.5" />}
                            {m.type === 'income' ? 'Ingreso (Entrada)' : 'Egreso (Gasto)'}
                          </span>
                        </td>

                        <td className="px-3 py-2.5">
                          <span className="text-[11px] font-bold text-primary block max-w-sm break-words">
                            {m.description}
                          </span>
                        </td>

                        <td className="px-3 py-2.5 text-right whitespace-nowrap">
                          <span
                            className={cn(
                              "text-xs font-black font-mono tabular-nums",
                              m.type === 'income' ? "text-emerald-600" : "text-red-600"
                            )}
                          >
                            {m.type === 'income' ? '+' : '-'}{formatMoney(m.amount, m.currencyCode)}
                          </span>
                        </td>

                        <td className="px-3 py-2.5 text-right whitespace-nowrap tabular-nums font-bold text-[10px] text-muted">
                          {formatMoney(cupAmount, baseCurrency.code)}
                        </td>

                        <td className="px-3 py-2.5 text-center whitespace-nowrap">
                          <div className="flex items-center justify-center gap-1.5">
                            <button
                              onClick={() => setSelectedMovementDetail(m)}
                              title="Ver Detalle del Movimiento"
                              className="h-11 min-w-11 px-2.5 sm:h-7 sm:min-w-0 inline-flex items-center justify-center gap-1 bg-violet-50 hover:bg-violet-100 dark:bg-violet-950/50 dark:hover:bg-violet-900/60 text-violet-700 dark:text-violet-300 text-[10px] sm:text-[9px] font-black uppercase rounded-lg border border-violet-200 dark:border-violet-900/50 transition-all active:scale-95 shadow-2xs cursor-pointer"
                            >
                              <Eye className="w-3 h-3 text-violet-600 dark:text-violet-300" />
                              <span>Detalle</span>
                            </button>
                            <button
                              onClick={() => handlePrintCashMovementTicket(m)}
                              title="Imprimir Vale de Movimiento (58mm)"
                              className="h-11 w-11 sm:h-7 sm:w-7 p-0 inline-flex items-center justify-center bg-subtle hover:bg-slate-200 dark:hover:bg-slate-800 text-primary rounded-lg transition-all border border-base active:scale-95 cursor-pointer shadow-2xs"
                            >
                              <Printer className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}

                  {filteredDetailedMovements.length === 0 && (
                    <tr>
                      <td colSpan={8} className="px-6 py-12 text-center text-muted text-[10px] font-bold uppercase">
                        No hay movimientos de caja registrados para el filtro seleccionado.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {/* Mobile list */}
            <ul className="divide-y divide-base md:hidden">
              {filteredDetailedMovements.slice(0, movementsVisibleCount).map((m) => {
                const dateObj = new Date(m.date);
                const curr = currencies.find(c => c.code === m.currencyCode);
                const rate = curr?.rateToBase || 1;
                const cupAmount = m.amount * rate;
                return (
                  <li key={m.id} className="space-y-2 p-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[11px] font-bold text-primary">
                            {dateObj.toLocaleDateString('es-CU', { timeZone: 'America/Havana', day: '2-digit', month: '2-digit', year: 'numeric' })}
                            {' '}
                            <span className="font-mono text-[9px] text-muted">
                              {dateObj.toLocaleTimeString('es-CU', { timeZone: 'America/Havana', hour: '2-digit', minute: '2-digit' })}
                            </span>
                          </span>
                          <span className="rounded border border-base bg-subtle px-1.5 py-0.5 text-[10px] font-black tracking-wider text-secondary">
                            {m.turnLabel}
                          </span>
                          <span
                            className={cn(
                              "palmyra-pill",
                              m.type === 'income'
                                ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300"
                                : "bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-300"
                            )}
                          >
                            {m.type === 'income' ? <ArrowUpRight className="h-3 w-3" /> : <ArrowDownRight className="h-3 w-3" />}
                            {m.type === 'income' ? 'Ingreso' : 'Egreso'}
                          </span>
                        </div>
                        <p className="mt-1 text-[12px] font-black uppercase text-primary">{m.workerName}</p>
                        <p className="text-[11px] font-bold uppercase text-muted">{m.branchName}</p>
                        <p className="mt-0.5 break-words text-[11px] font-bold text-secondary">{m.description}</p>
                      </div>
                      <div className="shrink-0 text-right">
                        <p className={cn(
                          "whitespace-nowrap font-mono text-[13px] font-black tabular-nums",
                          m.type === 'income' ? "text-emerald-600 dark:text-emerald-400" : "text-red-600 dark:text-red-400"
                        )}>
                          {m.type === 'income' ? '+' : '-'}{formatMoney(m.amount, m.currencyCode)}
                        </p>
                        <p className="whitespace-nowrap text-[10px] font-bold text-muted">
                          {formatMoney(cupAmount, baseCurrency.code)}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={() => setSelectedMovementDetail(m)}
                        title="Ver Detalle del Movimiento"
                        className="inline-flex min-h-9 flex-1 items-center justify-center gap-1 rounded-lg border border-violet-200 bg-violet-50 px-2 text-[11px] font-black uppercase text-violet-700 transition-all active:scale-95 dark:border-violet-900/50 dark:bg-violet-950/50 dark:text-violet-300"
                      >
                        <Eye className="h-3.5 w-3.5" />
                        Detalle
                      </button>
                      <button
                        onClick={() => handlePrintCashMovementTicket(m)}
                        title="Imprimir Vale de Movimiento (58mm)"
                        className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-base bg-subtle text-primary transition-all active:scale-95"
                      >
                        <Printer className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </li>
                );
              })}
              {filteredDetailedMovements.length === 0 && (
                <li className="px-6 py-12 text-center text-muted text-[10px] font-bold uppercase">
                  No hay movimientos de caja registrados para el filtro seleccionado.
                </li>
              )}
            </ul>
            {filteredDetailedMovements.length > movementsVisibleCount && (
              <div className="p-3 border-t border-base flex justify-center">
                <button onClick={() => setMovementsVisibleCount(c => c + 50)} className="px-6 py-2 bg-indigo-600 text-white rounded-xl text-[10px] font-black uppercase tracking-widest hover:bg-indigo-700 transition-all shadow-md active:scale-95">
                  Cargar más ({filteredDetailedMovements.length - movementsVisibleCount} restantes)
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB: TRANSFERENCIAS ENTRE SUCURSALES */}
      {activeTab === 'transfers' && (
        <div className="space-y-4 animate-in fade-in duration-200">
          {/* Top KPI Cards for Transfers */}
          <ReportsStatBubbles
            items={[
              { label: 'Total transferencias', value: String(transferStats.totalCount), hint: 'Envíos registrados', icon: ArrowLeftRight, tone: 'blue' },
              { label: 'Unidades movidas', value: `${transferStats.totalUnits} u.`, hint: 'Artículos transferidos', icon: Package, tone: 'violet' },
              { label: 'Mayor almacén origen', value: String(transferStats.topOrigin[0] || '—'), hint: `${transferStats.topOrigin[1]} uds despachadas`, icon: ArrowUpRight, tone: 'amber' },
              { label: 'Mayor sucursal destino', value: String(transferStats.topDest[0] || '—'), hint: `${transferStats.topDest[1]} uds recibidas`, icon: ArrowDownRight, tone: 'emerald' },
            ]}
          />

          {/* Subfilters bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 bg-secondary rounded-2xl border border-base">
            <div className="flex items-center gap-2 flex-wrap">
              {/* Origin Branch Filter */}
              <div className="flex items-center gap-1">
                <span className="text-[8px] font-black uppercase text-muted tracking-wider">Desde:</span>
                <select
                  value={transferFromFilter}
                  onChange={(e) => setTransferFromFilter(e.target.value)}
                  aria-label="Filtrar transferencias por origen"
                  className="min-h-11 sm:min-h-0 px-2 py-1 bg-subtle border border-base rounded-lg text-[10px] font-black uppercase text-primary outline-none focus-visible:ring-2 focus-visible:ring-violet-500 cursor-pointer"
                >
                  <option value="all">Todos los Orígenes</option>
                  {branches.map(b => (
                    <option key={b.id} value={b.id}>{b.name}</option>
                  ))}
                </select>
              </div>

              {/* Destination Branch Filter */}
              <div className="flex items-center gap-1">
                <span className="text-[8px] font-black uppercase text-muted tracking-wider">Hacia:</span>
                <select
                  value={transferToFilter}
                  onChange={(e) => setTransferToFilter(e.target.value)}
                  aria-label="Filtrar transferencias por destino"
                  className="min-h-11 sm:min-h-0 px-2 py-1 bg-subtle border border-base rounded-lg text-[10px] font-black uppercase text-primary outline-none focus-visible:ring-2 focus-visible:ring-violet-500 cursor-pointer"
                >
                  <option value="all">Todos los Destinos</option>
                  {branches.map(b => (
                    <option key={b.id} value={b.id}>{b.name}</option>
                  ))}                </select>
              </div>

              {/* Text Search */}
              <div className="relative min-w-[160px]">
                <input
                  type="text"
                  aria-label="Buscar transferencias por producto"
                  placeholder="Buscar producto..."
                  value={transferSearch}
                  onChange={(e) => setTransferSearch(e.target.value)}
                  className="min-h-11 sm:min-h-0 w-full pl-2.5 pr-2 py-1 bg-subtle border border-base rounded-lg text-[10px] font-bold text-primary placeholder:text-muted outline-none focus:border-violet-500"
                />
              </div>
            </div>

            <div className="text-[9px] font-bold text-muted">
              Mostrando {filteredTransfers.length} transferencias
            </div>
          </div>

          {/* Transfers Table */}
          <div className="bg-secondary rounded-2xl shadow-xs border border-base overflow-hidden">
            <div className="hidden md:block overflow-x-auto">
              <table aria-label="Transferencias entre sucursales" className="w-full min-w-[720px] text-left border-collapse">
                <thead>
                  <tr className="bg-subtle border-b border-base text-[8px] font-black text-muted uppercase tracking-[0.15em]">
                    <th scope="col" className="px-3 py-2.5">Fecha y Hora</th>
                    <th scope="col" className="px-3 py-2.5">Producto & Variante</th>
                    <th scope="col" className="px-3 py-2.5">Almacén Origen</th>
                    <th scope="col" className="px-3 py-2.5 text-center"></th>
                    <th scope="col" className="px-3 py-2.5">Sucursal Destino</th>
                    <th scope="col" className="px-3 py-2.5 text-center">Cantidad</th>
                    <th scope="col" className="px-3 py-2.5">Responsable</th>
                    <th scope="col" className="px-3 py-2.5 text-center">Acciones</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-base text-sm">
                  {filteredTransfers.slice(0, transfersVisibleCount).map((t) => {
                    const dateObj = new Date(t.date);
                    const fromBranch = branches.find(b => b.id === t.fromBranchId);
                    const toBranch = branches.find(b => b.id === t.toBranchId);
                    const worker = users.find(u => u.id === t.userId);
                    const workerName = worker?.name || 'Sistema';

                    return (
                      <tr key={t.id} className="hover:bg-subtle/50 transition-colors">
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <div className="text-[10px] font-bold text-primary">
                            {dateObj.toLocaleDateString('es-CU', { timeZone: 'America/Havana', day: '2-digit', month: '2-digit', year: 'numeric' })}
                          </div>
                          <div className="text-[8px] font-mono text-muted">
                            {dateObj.toLocaleTimeString('es-CU', { timeZone: 'America/Havana', hour: '2-digit', minute: '2-digit' })}
                          </div>
                        </td>

                        <td className="px-3 py-2.5">
                          <span className="text-[11px] font-black text-primary uppercase block">
                            {t.productName}
                          </span>
                          {t.variantLabel && (
                            <span className="text-[8px] font-bold text-muted uppercase">
                              Variante: {t.variantLabel}
                            </span>
                          )}
                        </td>

                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <span className="text-[9px] font-bold text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 px-2 py-0.5 rounded border border-amber-200 dark:border-amber-900/40 uppercase">
                            {fromBranch?.name || t.fromBranchName || 'Origen'}
                          </span>
                        </td>

                        <td className="px-3 py-2.5 text-center whitespace-nowrap">
                          <ArrowRight className="w-3.5 h-3.5 text-muted inline-block" />
                        </td>

                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <span className="text-[9px] font-bold text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 px-2 py-0.5 rounded border border-emerald-200 dark:border-emerald-900/40 uppercase">
                            {toBranch?.name || t.toBranchName || 'Destino'}
                          </span>
                        </td>

                        <td className="px-3 py-2.5 text-center whitespace-nowrap">
                          <span className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-black bg-subtle text-secondary border border-base">
                            {t.quantity} uds
                          </span>
                        </td>

                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <span className="text-[10px] font-bold text-muted uppercase">
                            {workerName}
                          </span>
                        </td>

                        <td className="px-3 py-2.5 text-center whitespace-nowrap">
                          <button
                            onClick={() => setSelectedTransferModal(t)}
                            title="Ver Detalle de Transferencia"
                            className="h-11 min-w-11 px-2.5 sm:h-7 sm:min-w-0 inline-flex items-center justify-center gap-1 bg-violet-50 hover:bg-violet-100 dark:bg-violet-950/50 dark:hover:bg-violet-900/60 text-violet-700 dark:text-violet-300 text-[10px] sm:text-[9px] font-black uppercase rounded-lg border border-violet-200 dark:border-violet-900/50 transition-all mx-auto active:scale-95 shadow-2xs cursor-pointer"
                          >
                            <Eye className="w-3 h-3 text-violet-600 dark:text-violet-300" />
                            <span>Detalle</span>
                          </button>
                        </td>
                      </tr>
                    );
                  })}

                  {filteredTransfers.length === 0 && (
                    <tr>
                      <td colSpan={8} className="px-6 py-12 text-center text-muted text-[10px] font-bold uppercase">
                        No hay transferencias de inventario registradas para el filtro seleccionado.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {/* Mobile list */}
            <ul className="divide-y divide-base md:hidden">
              {filteredTransfers.slice(0, transfersVisibleCount).map((t) => {
                const dateObj = new Date(t.date);
                const fromBranch = branches.find(b => b.id === t.fromBranchId);
                const toBranch = branches.find(b => b.id === t.toBranchId);
                const worker = users.find(u => u.id === t.userId);
                const workerName = worker?.name || 'Sistema';
                return (
                  <li key={t.id} className="space-y-2 p-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="text-[12px] font-black uppercase text-primary">{t.productName}</p>
                        {t.variantLabel && (
                          <p className="text-[10px] font-bold uppercase text-muted">Variante: {t.variantLabel}</p>
                        )}
                        <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px] font-bold uppercase">
                          <span className="rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-amber-700 dark:border-amber-900/40 dark:bg-amber-950/40 dark:text-amber-300">
                            {fromBranch?.name || t.fromBranchName || 'Origen'}
                          </span>
                          <ArrowRight className="h-3 w-3 shrink-0 text-muted" />
                          <span className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-emerald-700 dark:border-emerald-900/40 dark:bg-emerald-950/40 dark:text-emerald-300">
                            {toBranch?.name || t.toBranchName || 'Destino'}
                          </span>
                        </div>
                        <p className="mt-1 text-[11px] font-medium text-muted">
                          {dateObj.toLocaleDateString('es-CU', { timeZone: 'America/Havana', day: '2-digit', month: '2-digit', year: 'numeric' })}
                          {' '}
                          <span className="font-mono text-[9px]">
                            {dateObj.toLocaleTimeString('es-CU', { timeZone: 'America/Havana', hour: '2-digit', minute: '2-digit' })}
                          </span>
                          {' '}· {workerName}
                        </p>
                      </div>
                      <span className="shrink-0 rounded border border-base bg-subtle px-2 py-0.5 text-[11px] font-black text-secondary">
                        {t.quantity} uds
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={() => setSelectedTransferModal(t)}
                        title="Ver Detalle de Transferencia"
                        className="inline-flex min-h-9 flex-1 items-center justify-center gap-1 rounded-lg border border-violet-200 bg-violet-50 px-2 text-[11px] font-black uppercase text-violet-700 transition-all active:scale-95 dark:border-violet-900/50 dark:bg-violet-950/50 dark:text-violet-300"
                      >
                        <Eye className="h-3.5 w-3.5" />
                        Detalle
                      </button>
                    </div>
                  </li>
                );
              })}
              {filteredTransfers.length === 0 && (
                <li className="px-6 py-12 text-center text-muted text-[10px] font-bold uppercase">
                  No hay transferencias de inventario registradas para el filtro seleccionado.
                </li>
              )}
            </ul>
            {filteredTransfers.length > transfersVisibleCount && (
              <div className="p-3 border-t border-base flex justify-center">
                <button onClick={() => setTransfersVisibleCount(c => c + 50)} className="px-6 py-2 bg-indigo-600 text-white rounded-xl text-[10px] font-black uppercase tracking-widest hover:bg-indigo-700 transition-all shadow-md active:scale-95">
                  Cargar más ({filteredTransfers.length - transfersVisibleCount} restantes)
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      <ReportsTransactionDetailModal
        transaction={selectedDirectTxModal}
        products={products}
        users={users}
        branches={branches}
        getProductName={getProductName}
        formatMoney={formatMoney}
        onClose={() => setSelectedDirectTxModal(null)}
        onPrintShiftTicket={handlePrintShiftTicket}
        onVoidTransaction={handleVoidTransaction}
        onHideTransaction={handleHideTransactionFromDetail}
      />

      {/* Modal: Detalle de Transferencia entre Sucursales */}
      {selectedTransferModal && (
        <Suspense fallback={detailModalFallback}>
          <ReportsSelectedTransferModal {...{ branches, selectedTransferModal, setSelectedTransferModal }} />
        </Suspense>
      )}

      {/* Modal: Anular venta (motivo auditado + stock exacto a reponer) */}
      {voidTarget && (
        <ReportsVoidDialog
          transaction={voidTarget}
          returns={returns}
          bankTransactions={bankTransactions}
          busy={isVoiding}
          onCancel={() => { if (!isVoiding) setVoidTarget(null); }}
          onConfirm={confirmVoidTransaction}
        />
      )}

      {/* Modal: Eliminar turno completo (motivo auditado + reposición de stock) */}
      {shiftVoidTarget && (
        <div
          className="palmyra-overlay z-[var(--z-confirm)] flex items-center justify-center p-4"
          role="presentation"
          onMouseDown={event => {
            if (event.target === event.currentTarget && !isVoidingShift) setShiftVoidTarget(null);
          }}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="void-shift-title"
            className="palmyra-modal-panel palmyra-mobile-modal w-full max-w-md"
          >
            <div className="flex items-start gap-2.5 border-b border-base bg-rose-50/60 px-4 py-3.5 dark:bg-rose-950/30">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300">
                <Trash2 size={18} aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <h3 id="void-shift-title" className="text-sm font-black uppercase tracking-tight text-primary">Eliminar turno completo</h3>
                <p className="mt-0.5 text-[10px] font-bold uppercase tracking-wide text-muted">
                  {getSessionTurnLabel(shiftVoidTarget, sessionTurnMap)} · {shiftVoidTarget.workerName || 'Cajero'}
                </p>
              </div>
            </div>
            <div className="space-y-3 px-4 py-3.5">
              <p className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] font-bold text-rose-800 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-200">
                Se anularán todas las ventas del turno, el stock volverá al inventario y se eliminará la liquidación salarial asociada. Esta acción no se puede deshacer.
              </p>
              <label className="block">
                <span className="mb-1 block text-[9px] font-black uppercase tracking-widest text-muted">Motivo (queda auditado)</span>
                <textarea
                  value={shiftVoidReason}
                  onChange={event => setShiftVoidReason(event.target.value)}
                  rows={3}
                  maxLength={500}
                  disabled={isVoidingShift}
                  placeholder="Ej: turno duplicado por error de apertura"
                  className="w-full resize-none rounded-xl border border-base bg-subtle px-3 py-2 text-[12px] font-semibold text-primary outline-none focus:border-rose-400 disabled:opacity-60"
                />
              </label>
              {!navigator.onLine && (
                <p className="text-[10px] font-bold text-amber-700 dark:text-amber-300">
                  Sin conexión: el turno se elimina en este equipo y la nube lo confirmará al reconectar, después de sincronizar sus ventas.
                </p>
              )}
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-base bg-subtle px-4 py-3">
              <button
                type="button"
                onClick={() => setShiftVoidTarget(null)}
                disabled={isVoidingShift}
                className="min-h-10 rounded-xl border border-base bg-secondary px-3 text-[10px] font-black uppercase tracking-wider text-primary hover:bg-subtle disabled:opacity-50"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => void confirmVoidShift()}
                disabled={isVoidingShift || shiftVoidReason.trim().length < 3}
                className="inline-flex min-h-10 items-center justify-center gap-1.5 rounded-xl bg-rose-600 px-3 text-[10px] font-black uppercase tracking-wider text-white hover:bg-rose-700 disabled:opacity-50"
              >
                {isVoidingShift ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Trash2 size={14} aria-hidden="true" />}
                {isVoidingShift ? 'Eliminando…' : 'Eliminar turno'}
              </button>
            </div>
          </section>
        </div>
      )}

      {/* Modal: Detalle del Turno (horario, cobros, movimientos y productos) */}
      {expandedSessionRecord && (
        <ReportsSessionDetailModal
          session={expandedSessionRecord}
          allSessions={reconciledSessions}
          transactions={transactions}
          currencies={currencies}
          formatMoney={formatMoney}
          getProductName={product => getProductName(product as any)}
          hiddenTxIds={hiddenReportIds}
          sessionTurnLabel={getSessionTurnLabel(expandedSessionRecord, sessionTurnMap)}
          payrollItem={payrollList.find(item => item.sessionId === expandedSessionRecord.id) || null}
          discrepancyInfo={getSessionDiscrepancyInfo(expandedSessionRecord)}
          showDiscrepancy={shiftActionsAvailable}
          showShiftActions={shiftActionsAvailable}
          sessionHidden={expandedSessionHidden}
          onHideSession={shiftActionsAvailable ? handleToggleSessionVisibility : undefined}
          onVoidSession={shiftActionsAvailable ? handleRequestVoidShift : undefined}
          onClose={() => setExpandedSession(null)}
          onOpenDiscrepancy={session => {
            setExpandedSession(null);
            setSelectedDiscrepancyDetailSession(session);
          }}
          onPrint={sessionId => void handlePrintShiftTicket(sessionId)}
          onOpenTransaction={setSelectedDirectTxModal}
        />
      )}

      {/* Modal: Detalle y Auditoría de Descuadre y Cierre Forzado */}
      {selectedDiscrepancyDetailSession && (
        <Suspense fallback={detailModalFallback}>
          <ReportsDiscrepancyDetailModal {...{ addNotification, baseCurrency, branches, currencies, currentUser: store.currentUser, formatMoney, getSessionDiscrepancyInfo, handlePrintDiscrepancyTicket, handlePrintShiftTicket, selectedDiscrepancyDetailSession, sessionTurnMap, setSelectedDiscrepancyDetailSession, transactions, reconciledSessions, updateCashSession, users }} />
        </Suspense>
      )}

      {/* Modal: Detalle de Movimiento de Caja (Egreso / Ingreso) */}
      {selectedMovementDetail && (
        <Suspense fallback={detailModalFallback}>
          <ReportsMovementDetailModal {...{ baseCurrency, currencies, formatMoney, handlePrintCashMovementTicket, onSaveCorrection: handleSaveMovementCorrection, selectedMovementDetail, setSelectedMovementDetail }} />
        </Suspense>
      )}

      {/* Hidden Thermal Printer Area */}
      {printSession && (
        <Suspense fallback={null}>
          <ReportsPrintableSession {...{ formatMoney, getProductName, printBranch, printPayrollItem, printSession, products, reconciledSessions, sessionTurnMap, transactions, users }} />
        </Suspense>
      )}
    </div>
  );
}