export interface AIDiagnosticReport {
  executiveSummary: string;
  healthScore: number;
  topInsights: string[];
  cashAlerts: string[];
  inventoryAdvice: string[];
  strategicActions: string[];
  structuredAuditRows: Array<[string, string, string, string, string, string]>;
}

export interface ExcelExportData {
  businessName?: string;
  transactions: import('../../types').Transaction[];
  /**
   * Todas las ventas del equipo SIN los filtros de pantalla (fecha/sucursal/
   * vendedor/ocultos). Las hojas por turno (Cajas, Nómina, Discrepancias) deben
   * usar esta fuente: la pantalla calcula las ventas de cada turno con
   * `allTransactions`, y con `transactions` filtrado el Excel mostraba turnos
   * con «Venta Total Lograda 0» y comisiones recortadas al activar un filtro.
   */
  allTransactions?: import('../../types').Transaction[];
  cashSessions: import('../../types').CashRegisterSession[];
  /**
   * Turnos conciliados COMPLETOS (sin el filtro de pantalla). La adjudicación de
   * los tickets heredados debe decidirse contra todos los turnos: con la lista
   * filtrada, el dueño real puede estar fuera del filtro y el Excel asignaba el
   * ticket al turno equivocado o lo descartaba.
   */
  allSessions?: import('../../types').CashRegisterSession[];
  salarySettlements: import('../../types').SalarySettlement[];
  products: import('../../types').Product[];
  categories: import('../../types').Category[];
  currencies: import('../../types').Currency[];
  branches: import('../../types').Branch[];
  users: import('../../types').User[];
  customers: import('../../types').Customer[];
  bankTransactions: import('../../types').BankTransaction[];
  bankCards: import('../../types').BankCard[];
  inventory?: import('../../types').InventoryLevel[];
  transfers?: import('../../types').InventoryTransfer[];
  returns?: any[];
  warranties?: any[];
  baseCurrency: import('../../types').Currency;
  dateFilterLabel?: string;
  /** Modo de compensación vigente, para que la nómina exportada use la misma base salarial que la app. */
  companyCompensation?: { mode: 'fixed_product' | 'sales_percent'; percentRate: number };
  aiDiagnostic?: AIDiagnosticReport | null;
}
