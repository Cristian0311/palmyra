// PALMYRA synchronization remains warehouse-scoped and company-currency aware.
import { getSupabase } from '../../lib/supabase';
import { getActiveTenant } from '../tenant';
import type {
  Product, Category, Branch, InventoryLevel, User,
  BankCard, Customer, Transaction, CashRegisterSession,
  Warranty, ReturnItem, InventoryTransfer,
  TimeShift, Quote, BankTransaction, SupplierOrder, InventoryAudit, SalarySettlement, Supplier,
} from '../../types';
import type { SyncResult } from './core';
import { loadSaaSContext } from '../saas';
import { recordRequest } from '../requestBudget';
import { loadReturnsWarrantiesQuotesTimePayroll } from './pull/loadOperationalExtras';
import { mapBranch, mapProduct, mapUser, normalizeSaleItem } from './pull/mappers';
import { selectOperationalWarehouseRows } from '../../lib/teamWarehouses';
import { normalizeTransferStatus } from '../localDb/repositories';

// Ventana de arranque: el POS arranca con catálogo + operación reciente.
// El historial antiguo se pagina bajo demanda (loadHistoryPage) y nunca se
// descarga completo al iniciar.
export const BOOTSTRAP_WINDOW_DAYS = 90;
/** Tope de ventas por arranque (siempre <= 500). */
export const BOOTSTRAP_SALES_LIMIT = 300;
export const BOOTSTRAP_CASH_SESSIONS_LIMIT = 400;
export const BOOTSTRAP_CASH_MOVEMENTS_LIMIT = 500;
export const BOOTSTRAP_TRANSFERS_LIMIT = 200;
export const BOOTSTRAP_PURCHASE_ORDERS_LIMIT = 200;
export const BOOTSTRAP_EXTRAS_LIMIT = 200;
export const BOOTSTRAP_CUSTOMERS_LIMIT = 2000;
/**
 * Presupuesto de solicitudes de la ventana operativa por arranque.
 * Incluye las páginas extra de inventario/clientes: una empresa con varios
 * almacenes supera las 1000 filas y necesita 2-3 consultas por tabla.
 */
export const BOOTSTRAP_REQUEST_BUDGET = 34;
/** Filas máximas de líneas/pagos por consulta de ventana. */
export const BOOTSTRAP_SALE_CHILD_ROWS = 1000;

export const HISTORY_PAGE_DEFAULT_LIMIT = 100;
export const HISTORY_PAGE_MAX_LIMIT = 200;

export const HISTORY_TABLES = [
  'sales',
  'sale_items',
  'payments',
  'cash_sessions',
  'cash_movements',
  'transfers',
  'purchase_orders',
] as const;

export type HistoryTable = (typeof HISTORY_TABLES)[number];

/** cash_sessions no tiene created_at: su cursor real es opened_at. */
const HISTORY_CURSOR_COLUMN: Record<HistoryTable, string> = {
  sales: 'created_at',
  sale_items: 'created_at',
  payments: 'created_at',
  cash_sessions: 'opened_at',
  cash_movements: 'created_at',
  transfers: 'created_at',
  purchase_orders: 'created_at',
};

export type CloudPullMetrics = {
  /** Solicitudes totales (catálogo + ventana). */
  requests: number;
  /** Solicitudes de la ventana operativa (presupuesto BOOTSTRAP_REQUEST_BUDGET). */
  windowRequests: number;
  rows: number;
  tables: Record<string, number>;
  /** Consultas descartadas por presupuesto (nunca deberían ocurrir). */
  budgetDenied: number;
};

export function createPullMetrics(): CloudPullMetrics {
  return { requests: 0, windowRequests: 0, rows: 0, tables: {}, budgetDenied: 0 };
}

type QueryPhase = 'catalog' | 'window';

function countResult(metrics: CloudPullMetrics, table: string, phase: QueryPhase, data: unknown) {
  metrics.requests += 1;
  if (phase === 'window') metrics.windowRequests += 1;
  metrics.tables[table] = (metrics.tables[table] || 0) + 1;
  if (Array.isArray(data)) metrics.rows += data.length;
  else if (data) metrics.rows += 1;
}

function reportRequest(table: string, phase: QueryPhase, startedAt: number, ok: boolean) {
  recordRequest(`${phase}/${table}`, { ms: Date.now() - startedAt, ok });
}

function wrapQueryBuilder(builder: any, table: string, metrics: CloudPullMetrics, phase: QueryPhase): any {
  return new Proxy(builder, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (prop === 'then') {
        return (onFulfilled?: any, onRejected?: any) => {
          if (phase === 'window' && metrics.windowRequests >= BOOTSTRAP_REQUEST_BUDGET) {
            // Presupuesto agotado: se corta la consulta en lugar de gastar red.
            // Se devuelve ERROR (no vacío) para que la sección se marque fallida
            // y la caché local de esa sección no se sobrescriba con [].
            metrics.budgetDenied += 1;
            const denied = { data: null, error: new Error('Presupuesto de red agotado durante el arranque') };
            return Promise.resolve(onFulfilled ? onFulfilled(denied) : undefined);
          }
          const startedAt = Date.now();
          return target.then((res: any) => {
            countResult(metrics, table, phase, res?.data);
            reportRequest(table, phase, startedAt, !res?.error);
            return onFulfilled ? onFulfilled(res) : res;
          }, (error: unknown) => {
            reportRequest(table, phase, startedAt, false);
            if (onRejected) return onRejected(error);
            throw error;
          });
        };
      }
      if (typeof value === 'function') {
        return (...args: any[]) => wrapQueryBuilder(value.apply(target, args), table, metrics, phase);
      }
      return value;
    },
  });
}

/** Cliente que cuenta cada solicitud resuelta y respeta el presupuesto. */
export function createCountingClient(base: any, metrics: CloudPullMetrics, phase: QueryPhase): any {
  if (!base || typeof base.from !== 'function') throw new Error('Cliente Supabase no válido para el bootstrap.');
  return new Proxy(base, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      if (prop === 'from') {
        return (table: string) => wrapQueryBuilder(value.call(target, table), table, metrics, phase);
      }
      return value.bind(target);
    },
  });
}

type TenantLike = { companyId: string };

/** Estado de una sección del arranque: nunca detiene a las demás. */
export type BootstrapSectionStatus = {
  ok: boolean;
  /** Etiqueta humana para logs y UI ("Almacenes", "Productos"...). */
  label: string;
  /** Filas remotas recibidas (0 si la sección falló). */
  rows: number;
  /** Filas que el filtro de negocio deja fuera de la UI (archivadas/inactivas). */
  hidden?: number;
  error?: string;
  ms: number;
};

/** Informe del arranque: cada sección se resuelve por separado. */
export type BootstrapReport = {
  ok: boolean;
  companyId: string;
  sinceIso: string;
  sections: Record<string, BootstrapSectionStatus>;
  errors: Array<{ section: string; label: string; message: string }>;
  /** Consultas auxiliares degradadas que no invalidan su sección principal. */
  warnings: string[];
};

export function describeBootstrapError(error: unknown): string {
  const raw = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : (error as any)?.message ?? '';
  const clean = String(raw).replace(/\s+/g, ' ').trim();
  return clean || 'Error desconocido al consultar la nube';
}

/** Resultado de una consulta aislada: `ok:false` nunca detiene al resto. */
type Settled<T> = { ok: boolean; data?: T; error?: string };

/** Resuelve una consulta aislada: un error se devuelve, no se propaga. */
async function settle<T>(work: () => PromiseLike<{ data?: T; error?: any }>): Promise<Settled<T>> {
  try {
    const res = await work();
    if (res?.error) return { ok: false, error: describeBootstrapError(res.error) };
    return { ok: true, data: (res?.data ?? ([] as unknown as T)) as T };
  } catch (error) {
    return { ok: false, error: describeBootstrapError(error) };
  }
}

/** Filas por respuesta de PostgREST: más que esto no llega en una consulta. */
export const CLOUD_PAGE_SIZE = 1000;

/**
 * Descarga una tabla completa página a página.
 *
 * PostgREST/Supabase corta cada respuesta en ~1000 filas: una consulta sin
 * `range` devolvía el catálogo o el inventario a medias y las filas restantes
 * desaparecían sin error (productos, códigos de barras y existencias "faltaban".
 * Si cualquier página falla se devuelve `ok:false` para que la sección se marque
 * fallida y la store conserve su copia local, nunca una lista truncada.
 */
async function settlePaged(
  fetchPage: (from: number, to: number) => PromiseLike<{ data?: any[] | null; error?: any }>,
  pageSize: number = CLOUD_PAGE_SIZE
): Promise<Settled<any[]>> {
  const rows: any[] = [];
  const size = Math.max(1, Math.trunc(pageSize));
  for (let from = 0; ; from += size) {
    try {
      const res = await fetchPage(from, from + size - 1);
      if (res?.error) return { ok: false, error: describeBootstrapError(res.error) };
      const page = Array.isArray(res?.data) ? res.data : [];
      rows.push(...page);
      if (page.length < size) return { ok: true, data: rows };
    } catch (error) {
      return { ok: false, error: describeBootstrapError(error) };
    }
  }
}

type CatalogRefs = {
  productRows: any[];
  variantRows: any[];
  barcodeRows: any[];
  employeeRows: any[];
  defaultCurrencyCode: string;
  productMap: Map<string, Product>;
  variantMap: Map<string, string>;
  employeeNames: Map<string, string>;
};

type CatalogOptions = {
  client?: any;
  tenant?: TenantLike;
  includeSaasUser?: boolean;
};

type CatalogParts = {
  tenant: TenantLike;
  warehouses: any[];
  branches: Branch[];
  categories: any[];
  products: Product[];
  users: User[];
  currencies: any[];
  /** `null` cuando la sección de ajustes falló: no se pisa la caché local. */
  storeConfig: any;
  receiptConfig: any;
  refs: CatalogRefs;
  sections: Record<string, BootstrapSectionStatus>;
  errors: Array<{ section: string; label: string; message: string }>;
  warnings: string[];
};

function status(ok: boolean, label: string, rows: number, ms: number, extra?: { hidden?: number; error?: string }): BootstrapSectionStatus {
  const entry: BootstrapSectionStatus = { ok, label, rows, ms };
  if (extra?.hidden !== undefined) entry.hidden = extra.hidden;
  if (extra?.error) entry.error = extra.error;
  return entry;
}

/**
 * Catálogo por secciones independientes. Se mantienen los filtros de negocio
 * en la ASIGNACIÓN (una bodega archivada no se ofrece para operar), pero las
 * filas archivadas/inactivas viajan igual y se informan en `hidden`, de modo
 * que el arranque pueda conservar las que el dispositivo ya referencia.
 */
async function loadCatalogSections(options: CatalogOptions = {}): Promise<CatalogParts> {
  const tenant = (options.tenant || await getActiveTenant()) as TenantLike;
  if (!tenant?.companyId) throw new Error('No se pudo resolver la empresa activa para el arranque.');
  const supabase = options.client || getSupabase()!;
  if (!supabase) throw new Error('Supabase no está configurado.');

  const started = Date.now();
  // Tablas de catálogo que pueden superar el tope de filas por respuesta se
  // descargan paginadas; las pequeñas (almacenes, monedas, ajustes) no.
  const [warehousesR, categoriesR, productsR, employeesR, accessR, companyR, variantsR, barcodeR, kitR, currenciesR, ratesR, pricesR, compensationR, settingsR] = await Promise.all([
    settle<any[]>(() => supabase.from('warehouses').select('*').eq('company_id', tenant.companyId).order('created_at', { ascending: true })),
    settle<any[]>(() => supabase.from('categories').select('*').eq('company_id', tenant.companyId).order('created_at', { ascending: true })),
    settlePaged((from, to) => supabase.from('products').select('*').eq('company_id', tenant.companyId).order('created_at', { ascending: true }).order('id', { ascending: true }).range(from, to)),
    settlePaged((from, to) => supabase.from('employees').select('*').eq('company_id', tenant.companyId).eq('active', true).order('created_at', { ascending: true }).order('id', { ascending: true }).range(from, to)),
    settlePaged((from, to) => supabase.from('employee_warehouse_access').select('*').eq('company_id', tenant.companyId).order('employee_id', { ascending: true }).range(from, to)),
    settle<any>(() => supabase.from('companies').select('id,name,default_currency_code,timezone').eq('id', tenant.companyId).single()),
    settlePaged((from, to) => supabase.from('product_variants').select('*').eq('company_id', tenant.companyId).eq('active', true).order('id', { ascending: true }).range(from, to)),
    settlePaged((from, to) => supabase.from('product_barcodes').select('*').eq('company_id', tenant.companyId).eq('active', true).order('id', { ascending: true }).range(from, to)),
    settlePaged((from, to) => supabase.from('product_kit_components').select('*').eq('company_id', tenant.companyId).order('kit_product_id', { ascending: true }).order('component_product_id', { ascending: true }).range(from, to)),
    settle<any[]>(() => supabase.from('currencies').select('*').eq('active', true).order('code')),
    settle<any[]>(() => supabase.from('exchange_rates').select('base_currency,quote_currency,rate,effective_at').eq('company_id', tenant.companyId).order('effective_at', { ascending: false })),
    settlePaged((from, to) => supabase.from('product_prices').select('product_id,currency_code,price,valid_from,valid_to').eq('company_id', tenant.companyId).is('valid_to', null).order('valid_from', { ascending: false }).order('product_id', { ascending: true }).range(from, to)),
    settle<any>(() => supabase.from('compensation_settings').select('mode,percent_rate,active').eq('company_id', tenant.companyId).maybeSingle()),
    settle<any>(() => supabase.from('company_settings').select('settings').eq('company_id', tenant.companyId).maybeSingle()),
  ]);
  const catalogMs = Date.now() - started;

  const warehouses = warehousesR.ok ? (warehousesR.data || []) : [];
  // Las filas bajas viajan igual: `hidden` necesita contarlas y el histórico
  // necesita su nombre. Lo que NO puede llegar a la store es un almacén dado de
  // baja, porque `mapBranch` lo re-proyectaba y resucitaba tras eliminarlo.
  const retiredWarehouseRows = warehouses.filter((w:any) => w.active === false);
  const operationalWarehouses = selectOperationalWarehouseRows(warehouses);
  const categories = categoriesR.ok ? (categoriesR.data || []) : [];
  const productRows = productsR.ok ? (productsR.data || []) : [];
  const employeeRows = employeesR.ok ? (employeesR.data || []) : [];
  const accessRows = employeesR.ok && accessR.ok ? (accessR.data || []) : [];
  const companyRow = companyR.ok ? (companyR.data || null) : null;
  const variantRows = variantsR.ok ? (variantsR.data || []) : [];
  const barcodeRows = barcodeR.ok ? (barcodeR.data || []) : [];
  const kitRows = kitR.ok ? (kitR.data || []) : [];
  const currencyRows = currenciesR.ok ? (currenciesR.data || []) : [];
  const rateRows = ratesR.ok ? (ratesR.data || []) : [];
  const priceRows = pricesR.ok ? (pricesR.data || []) : [];

  const warnings: string[] = [];
  if (productsR.ok) {
    if (!variantsR.ok) warnings.push('Variantes de producto no disponibles: ' + variantsR.error);
    if (!barcodeR.ok) warnings.push('Códigos de barras no disponibles: ' + barcodeR.error);
    if (!kitR.ok) warnings.push('Componentes de kit no disponibles: ' + kitR.error);
    if (!pricesR.ok) warnings.push('Precios canónicos no disponibles: ' + pricesR.error);
  }
  if (employeesR.ok && !accessR.ok) warnings.push('Accesos a almacenes no disponibles: ' + accessR.error);

  const variantsByProduct = new Map<string, any[]>();
  for (const v of variantRows) {
    const arr = variantsByProduct.get(v.product_id) || [];
    arr.push(v);
    variantsByProduct.set(v.product_id, arr);
  }
  const kitsByProduct = new Map<string, any[]>();
  for (const k of kitRows) {
    const arr = kitsByProduct.get(k.kit_product_id) || [];
    arr.push(k);
    kitsByProduct.set(k.kit_product_id, arr);
  }
  const barcodeByProduct = new Map<string, string>();
  for (const b of barcodeRows) {
    if (!barcodeByProduct.has(b.product_id)) barcodeByProduct.set(b.product_id, b.barcode || '');
  }
  const productById = new Map<string, Product>();
  const defaultCurrency = companyRow?.default_currency_code || 'USD';
  const priceByProduct = new Map<string, number>();
  for (const row of priceRows) {
    if (row.currency_code !== defaultCurrency || priceByProduct.has(row.product_id)) continue;
    priceByProduct.set(row.product_id, Number(row.price) || 0);
  }
  const products = productRows.map((p:any) => {
    const firstBarcode = barcodeByProduct.get(p.id) || '';
    const item = mapProduct(p, firstBarcode, kitsByProduct.get(p.id) || []);
    const variants = variantsByProduct.get(p.id) || [];
    item.availableSizes = variants.filter((v:any) => v.active !== false && v.attributes?.type === 'size').map((v:any) => String(v.name));
    item.availableColors = variants.filter((v:any) => v.active !== false && v.attributes?.type === 'color').map((v:any) => String(v.name));
    const canonicalPrice = priceByProduct.get(p.id);
    if (canonicalPrice !== undefined) {
      item.price = canonicalPrice;
      item.margin = canonicalPrice - Number(item.costPrice || 0);
    }
    productById.set(item.id, item);
    return item;
  });

  let saasContext: any = null;
  if (options.includeSaasUser !== false) {
    try {
      saasContext = await loadSaaSContext();
    } catch (error) {
      // El usuario administrador del contexto SaaS es un extra: su fallo no
      // debe impedir que el catálogo y el equipo lleguen al POS.
      warnings.push('Contexto de cuenta no disponible: ' + describeBootstrapError(error));
    }
  }
  const ctx = saasContext;
  const compensationSettings = compensationR.ok ? (compensationR.data || null) : null;
  const globalCompensationMode: User['compensationType'] = compensationSettings?.mode === 'sales_percent' ? 'sales_percentage' : 'fixed_product';
  const globalSalesPercentage = Math.max(0, Math.min(100, Number(compensationSettings?.percent_rate) || 0));

  const users: User[] = [
    ...(ctx?.user && ctx.roleKey === 'admin' ? [{
      ...ctx.user,
      id: ctx.authUserId,
      email: ctx.user.email || '',
      role: 'admin' as const,
      baseSalary: 0,
      commissionRate: globalSalesPercentage,
      compensationType: globalCompensationMode,
      permissions: ['pos.access','reports.view','inventory.manage','settings.manage','cash.close'],
      isActive: true,
    }] : []),
    ...employeeRows.map((e:any) => mapUser(e, accessRows))
  ];

  const branches = operationalWarehouses.map(mapBranch);

  const latestRates = new Map<string, number>();
  for (const row of rateRows) {
    if (!latestRates.has(row.quote_currency)) latestRates.set(row.quote_currency, Number(row.rate) || 0);
  }
  const baseCurrencyCode = companyRow?.default_currency_code || 'USD';
  const currencies = currencyRows.map((c:any) => ({
    code: c.code,
    name: c.name || c.code,
    symbol: c.symbol || c.code,
    rateToBase: c.code === baseCurrencyCode ? 1 : (latestRates.get(c.code) || 1),
    isBase: c.code === baseCurrencyCode,
  }));

  const settings = settingsR.ok && settingsR.data?.settings && typeof settingsR.data.settings === 'object'
    ? settingsR.data.settings
    : null;
  // Sin ajustes remotos no se inventa configuración: `null` deja intacta la local.
  // `*_config` es el respaldo para las filas que escribió el replay offline antes
  // de que ese camino usara la clave camelCase que lee el resto del sistema.
  const storeConfig = settingsR.ok
    ? (settings?.storeConfig || settings?.store_config || {
        storeName: companyRow?.name || 'PALMYRA POS',
        address: '',
        phone: '',
        receiptNotes: '',
        darkMode: false
      })
    : null;
  const receiptConfig = settingsR.ok
    ? (settings?.receiptConfig || settings?.receipt_config || {
        showLogo: false, showAddress: true, showPhone: true, showFooter: true,
        footerText: 'Gracias por su compra.',
        businessName: companyRow?.name || 'PALMYRA POS',
        businessAddress: '',
        businessPhone: '',
        printerWidth: '80mm',
        autoPrint: false
      })
    : null;

  const refs: CatalogRefs = {
    productRows,
    variantRows,
    barcodeRows,
    employeeRows,
    defaultCurrencyCode: baseCurrencyCode,
    productMap: productById,
    variantMap: new Map(variantRows.map((v:any) => [String(v.id), String(v.name)])),
    employeeNames: new Map(employeeRows.map((e:any) => [String(e.id), String(e.full_name)])),
  };

  const sections: Record<string, BootstrapSectionStatus> = {
    warehouses: status(warehousesR.ok, 'Almacenes', operationalWarehouses.length, catalogMs, {
      hidden: retiredWarehouseRows.length,
      error: warehousesR.ok ? undefined : warehousesR.error,
    }),
    categories: status(categoriesR.ok, 'Categorías', categories.length, catalogMs, {
      hidden: categories.filter((c:any) => c.active === false).length,
      error: categoriesR.ok ? undefined : categoriesR.error,
    }),
    products: status(productsR.ok, 'Productos', products.length, catalogMs, {
      hidden: productRows.filter((p:any) => p.status === 'archived').length,
      error: productsR.ok ? undefined : productsR.error,
    }),
    users: status(employeesR.ok, 'Equipo', users.length, catalogMs, {
      error: employeesR.ok ? undefined : employeesR.error,
    }),
    currencies: status(currenciesR.ok, 'Monedas y tasas', currencies.length, catalogMs, {
      error: currenciesR.ok ? undefined : currenciesR.error,
    }),
    settings: status(settingsR.ok, 'Configuración de la empresa', settingsR.ok ? 1 : 0, catalogMs, {
      error: settingsR.ok ? undefined : settingsR.error,
    }),
  };
  const errors = Object.entries(sections)
    .filter(([, entry]) => !entry.ok)
    .map(([section, entry]) => ({ section, label: entry.label, message: entry.error || 'Error desconocido' }));

  return {
    tenant,
    warehouses,
    branches,
    categories,
    products,
    users,
    currencies,
    storeConfig,
    receiptConfig,
    refs,
    sections,
    errors,
    warnings,
  };
}

/** Catálogo estricto para los llamadores que exigen el bloque completo. */
async function loadCatalog(options: CatalogOptions = {}) {
  const parts = await loadCatalogSections(options);
  const essential = ['warehouses', 'categories', 'products', 'users', 'currencies', 'settings'];
  const failed = parts.errors.find(entry => essential.includes(entry.section));
  if (failed) throw new Error(`${failed.label}: ${failed.message}`);
  for (const warning of parts.warnings) console.warn('[PALMYRA] Catálogo degradado: ' + warning);
  return parts;
}

type InventoryOptions = {
  client?: any;
  tenant?: TenantLike;
  productRows?: any[];
};

async function loadInventory(branchId?: string, options: InventoryOptions = {}) {
  const tenant = (options.tenant || await getActiveTenant()) as TenantLike;
  const supabase = options.client || getSupabase()!;
  // Existencias: se paginan porque una empresa con varios almacenes supera con
  // facilidad las 1000 filas por respuesta (p. ej. 214 productos × 6 almacenes)
  // y el stock restante se perdía sin error.
  const baseOutcome = await settlePaged((from, to) => {
    let q = supabase.from('stock_balances').select('*').eq('company_id', tenant.companyId);
    if (branchId) q = q.eq('warehouse_id', branchId);
    return q
      .order('warehouse_id', { ascending: true })
      .order('product_id', { ascending: true })
      .range(from, to);
  });
  if (!baseOutcome.ok) throw new Error(baseOutcome.error);
  const baseRows = baseOutcome.data || [];

  const variantOutcome = await settlePaged((from, to) => {
    let vq = supabase.from('variant_stock_balances').select('*,product_variants(name)').eq('company_id', tenant.companyId);
    if (branchId) vq = vq.eq('warehouse_id', branchId);
    return vq
      .order('warehouse_id', { ascending: true })
      .order('product_id', { ascending: true })
      .order('variant_id', { ascending: true })
      .range(from, to);
  });
  if (!variantOutcome.ok) throw new Error(variantOutcome.error);
  const variantRows = variantOutcome.data || [];

  // El catálogo ya trae el stock mínimo: se reutiliza para no duplicar consultas.
  let productRows = options.productRows;
  if (!productRows) {
    const productsRes = await settlePaged((from, to) =>
      supabase.from('products').select('id,minimum_stock').eq('company_id', tenant.companyId).order('id', { ascending: true }).range(from, to));
    if (!productsRes.ok) throw new Error(productsRes.error);
    productRows = productsRes.data || [];
  }
  const minByProduct = new Map<string, number>((productRows || []).map((p:any) => [p.id, Number(p.minimum_stock) || 0]));

  const inventory: InventoryLevel[] = [];
  for (const r of baseRows || []) {
    inventory.push({
      id: `${r.warehouse_id}-${r.product_id}-base`,
      productId: r.product_id,
      branchId: r.warehouse_id,
      quantity: Number(r.quantity) || 0,
      minQuantity: minByProduct.get(r.product_id) || 0
    });
  }
  for (const r of variantRows || []) {
    inventory.push({
      id: `${r.warehouse_id}-${r.product_id}-${r.variant_id}`,
      productId: r.product_id,
      branchId: r.warehouse_id,
      variantLabel: r.product_variants?.name || r.variant_id,
      quantity: Number(r.quantity) || 0,
      minQuantity: minByProduct.get(r.product_id) || 0    });
  }
  return inventory;
}

type SaleRefs = {
  productMap: Map<string, Product>;
  variantMap: Map<string, string>;
  employeeNames: Map<string, string>;
  defaultCurrencyCode: string;
};

type SalesOptions = {
  client?: any;
  tenant?: TenantLike;
  /** Solo ventas creadas desde esta fecha (ventana de arranque). */
  sinceIso?: string;
  /** Keyset: solo ventas anteriores a esta fecha (historial bajo demanda). */
  beforeIso?: string | null;
  refs?: SaleRefs;
  /** Máximo de líneas/pagos por lote; una sola consulta por tabla. */
  childRowCap?: number;
};

// Referencias compartidas: sin ellas se consultan una vez por bloque.
async function loadSaleRefs(supabase: any, companyId: string): Promise<SaleRefs> {
  // Productos, variantes, códigos y equipo también se paginan: sin ello el
  // historial mostraba "Producto" para todo lo que excedía una página remota.
  const [productsRes, variantsRes, companyRes, barcodeRes, employeesRes] = await Promise.all([
    settlePaged((from, to) => supabase.from('products').select('*').eq('company_id', companyId).order('id', { ascending: true }).range(from, to)),
    settlePaged((from, to) => supabase.from('product_variants').select('id,name').eq('company_id', companyId).order('id', { ascending: true }).range(from, to)),
    settle<any>(() => supabase.from('companies').select('default_currency_code').eq('id', companyId).single()),
    settlePaged((from, to) => supabase.from('product_barcodes').select('product_id,barcode').eq('company_id', companyId).eq('active', true).order('id', { ascending: true }).range(from, to)),
    settlePaged((from, to) => supabase.from('employees').select('id,full_name,user_id').eq('company_id', companyId).order('id', { ascending: true }).range(from, to)),
  ]);
  if (!productsRes.ok) throw new Error(productsRes.error);
  if (!variantsRes.ok) throw new Error(variantsRes.error);
  if (!companyRes.ok) throw new Error(companyRes.error);
  if (!barcodeRes.ok) throw new Error(barcodeRes.error);
  if (!employeesRes.ok) throw new Error(employeesRes.error);
  const barcodeByProduct = new Map<string, string>();
  for (const b of barcodeRes.data || []) {
    if (!barcodeByProduct.has(b.product_id)) barcodeByProduct.set(b.product_id, b.barcode || '');
  }
  const productMap = new Map<string, Product>();
  for (const p of productsRes.data || []) productMap.set(p.id, mapProduct(p, (barcodeByProduct.get(p.id)) || ''));
  return {
    productMap,
    variantMap: new Map<string,string>((variantsRes.data || []).map((v:any)=>[v.id,v.name])),
    employeeNames: new Map<string,string>((employeesRes.data || []).map((e:any)=>[e.id,e.full_name])),
    defaultCurrencyCode: companyRes.data?.default_currency_code || 'CUP',
  };
}

async function loadSales(branchId?: string, limit = 500, cashSessionIds?: string[], options: SalesOptions = {}) {
  const tenant = (options.tenant || await getActiveTenant()) as TenantLike;
  const supabase = options.client || getSupabase()!;
  // Paginate explicitly instead of imposing a hidden 5,000-sale ceiling.
  // Reports/POS history must not silently lose older sales once a business grows.
  const maxRows = Math.max(limit, 0);
  const pageSize = maxRows > 0 ? Math.min(500, maxRows) : 500;
  const sales: any[] = [];
  for (let from = 0; ; from += pageSize) {
    let salesQ = supabase
      .from('sales')
      .select('*')
      .eq('company_id', tenant.companyId)
      // A voided shift is deleted from the operator's point of view: neither
      // the shift nor its tickets must reappear after a refresh.
      .neq('status', 'voided')
      .order('created_at', { ascending: false });
    if (options.sinceIso) salesQ = salesQ.gte('created_at', options.sinceIso);
    if (options.beforeIso) salesQ = salesQ.lt('created_at', options.beforeIso);
    if (branchId) salesQ = salesQ.eq('warehouse_id', branchId);
    if (cashSessionIds?.length) salesQ = salesQ.in('cash_session_id', cashSessionIds);
    // With a limit the range is bounded; the full-manual path keeps paging.
    salesQ = maxRows > 0 ? salesQ.range(from, Math.min(from + pageSize, maxRows) - 1) : salesQ.range(from, from + pageSize - 1);
    const { data: page, error: salesErr } = await salesQ;
    if (salesErr) throw salesErr;
    if (!page?.length) break;
    sales.push(...page);
    if (page.length < pageSize || (maxRows > 0 && sales.length >= maxRows)) break;
  }
  const selectedSales = maxRows > 0 ? sales.slice(0, maxRows) : sales;
  const ids = selectedSales.map((s:any) => s.id);
  if (!ids.length) return [] as Transaction[];

  const refs = options.refs || await loadSaleRefs(supabase, tenant.companyId);
  const { productMap, variantMap, employeeNames, defaultCurrencyCode } = refs;

  // Supabase .in() is batched to keep URL/query sizes bounded for large histories.
  const itemRows: any[] = [];
  const paymentRows: any[] = [];
  for (let i = 0; i < ids.length; i += 400) {
    const batch = ids.slice(i, i + 400);
    // A batch can still contain >1,000 sale lines/payments. Paginate child
    // tables too or a ticket with many items can be silently truncated by the
    // PostgREST row cap even though the parent sales were loaded successfully.
    if (options.childRowCap) {
      const cap = Math.max(1, Math.trunc(options.childRowCap));
      const [itemsRes, paymentsRes] = await Promise.all([
        supabase.from('sale_items').select('*').in('sale_id',batch).order('id',{ascending:true}).limit(cap),
        supabase.from('payments').select('*').in('sale_id',batch).order('id',{ascending:true}).limit(cap),
      ]);
      if (itemsRes.error) throw itemsRes.error;
      if (paymentsRes.error) throw paymentsRes.error;
      itemRows.push(...(itemsRes.data || []));
      paymentRows.push(...(paymentsRes.data || []));
      continue;
    }
    for (let from = 0; ; from += 500) {
      const {data,error}=await supabase.from('sale_items').select('*').in('sale_id',batch).order('id',{ascending:true}).range(from,from+499);
      if(error) throw error;
      if(!data?.length) break;
      itemRows.push(...data);
      if(data.length<500) break;
    }
    for (let from = 0; ; from += 500) {
      const {data,error}=await supabase.from('payments').select('*').in('sale_id',batch).order('id',{ascending:true}).range(from,from+499);
      if(error) throw error;
      if(!data?.length) break;
      paymentRows.push(...data);
      if(data.length<500) break;
    }
  }

  const itemsBySale = new Map<string, any[]>();
  for (const item of itemRows) {
    const arr = itemsBySale.get(item.sale_id) || [];
    arr.push(item);
    itemsBySale.set(item.sale_id, arr);
  }
  const paymentsBySale = new Map<string, any[]>();
  for (const p of paymentRows) {
    const arr = paymentsBySale.get(p.sale_id) || [];
    arr.push(p);
    paymentsBySale.set(p.sale_id, arr);
  }

  return selectedSales.map((s:any) => {
    const itemRows = itemsBySale.get(s.id) || [];
    const pRows = paymentsBySale.get(s.id) || [];
    const payments = pRows.map((p:any) => ({
      // The database uses bank_transfer; the UI/domain model uses transfer.
      method: p.method === 'bank_transfer' ? 'transfer' : (p.method || 'cash'),
      amount: Number(p.amount) || 0,
      currencyCode: p.currency_code || s.currency_code || defaultCurrencyCode,
      exchangeRate: Number(p.exchange_rate) || 1,
      bankCardId: undefined
    }));
    // Migrated sales retain the original POS payload in metadata so fields that
    // do not have first-class columns (notably change/vuelto) survive a reload.
    const legacyTransaction = s.metadata?.legacy_transaction && typeof s.metadata.legacy_transaction === 'object'
      ? s.metadata.legacy_transaction
      : {};
    const rawChangePayments = Array.isArray(legacyTransaction.change_payments)
      ? legacyTransaction.change_payments
      : [];
    const changePayments = rawChangePayments.map((cp:any) => ({
      method: 'cash' as const,
      amount: Number(cp.amount) || 0,
      currencyCode: (cp.currencyCode || cp.currency_code || defaultCurrencyCode) as Transaction['payments'][number]['currencyCode'],
      exchangeRate: Number(cp.exchangeRate ?? cp.exchange_rate) || 1,
    })).filter((cp:any) => cp.amount > 0);
    const changeGiven = Number(legacyTransaction.change_given ?? s.metadata?.change_given) || 0;
    const sourceSubtotal = Number(legacyTransaction.subtotal);
    const sourceTax = Number(legacyTransaction.tax);
    const sourceDiscount = Number(legacyTransaction.discount);
    const subtotal = Number.isFinite(sourceSubtotal) ? sourceSubtotal : (Number(s.total) || 0);
    const tax = Number.isFinite(sourceTax) ? sourceTax : 0;
    const discount = Number.isFinite(sourceDiscount) ? sourceDiscount : 0;
    const userId = s.employee_id || s.seller_user_id || '';
    return {
      id: s.metadata?.ticket_id || s.id,
      remoteId: s.id,
      ticketNumber: s.metadata?.ticket_number || s.metadata?.ticket_id || undefined,
      branchId: s.warehouse_id,
      userId,
      cashierName: employeeNames.get(s.employee_id) || undefined,
      date: s.created_at,
      // Día de negocio elegido al arquear (solo los turnos cerrados con fecha
      // retroactiva lo llevan). Reportes agrupa por este campo.
      businessDate: typeof s.metadata?.businessDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.metadata.businessDate)
        ? s.metadata.businessDate
        : undefined,
      subtotal,
      tax,
      discount,
      total: Number(s.total) || 0,
      payments,
      changeGiven,
      changePayments: changePayments.length ? changePayments : undefined,
      items: itemRows.map((it:any,i:number)=>normalizeSaleItem(it,productMap,variantMap,s.id,i)),
      status: s.status === 'refunded' ? 'refunded' : 'completed',
      customerId: s.customer_id || undefined,
      sessionId: s.cash_session_id || undefined,
      notes: s.notes || '',
      paymentMethod: payments[0]?.method || 'cash',
      sellerEmployeeIds: Array.isArray(s.metadata?.sellerEmployeeIds)
        ? s.metadata.sellerEmployeeIds.map((id:any) => String(id)).filter(Boolean)
        : undefined,
      // Reports visibility is stored in metadata so hiding a ticket never
      // mutates the sale, its payments or the inventory.
      reportHidden: Boolean(s.metadata?.report_visibility?.hidden),
      reportHiddenAt: typeof s.metadata?.report_visibility?.updated_at === 'string'
        ? s.metadata.report_visibility.updated_at
        : undefined,
    } as Transaction;
  });
}

type CashSessionOptions = {
  client?: any;
  tenant?: TenantLike;
  /** Ventana: turnos abiertos siempre + turnos abiertos desde esta fecha. */
  sinceIso?: string;
  sessionLimit?: number;
  movementSinceIso?: string;
  movementLimit?: number;
  includeProfiles?: boolean;
  refs?: { employeeRows?: any[]; defaultCurrencyCode?: string };
};

async function loadCashSessions(branchId?: string, options: CashSessionOptions = {}) {
  const tenant = (options.tenant || await getActiveTenant()) as TenantLike;
  const supabase = options.client || getSupabase()!;

  const [registersRes, employeesRes, companyRes] = await Promise.all([
    // Todas las cajas, también las desactivadas: se usan solo para saber a qué
    // almacén pertenece cada turno histórico. Filtrar por `active` dejaba esos
    // turnos con `branchId` vacío y desaparecían de los reportes por sucursal.
    supabase.from('cash_registers').select('*').eq('company_id',tenant.companyId),
    options.refs?.employeeRows
      ? Promise.resolve({ data: options.refs.employeeRows, error: null })
      : supabase.from('employees').select('id,full_name,user_id').eq('company_id',tenant.companyId),
    options.refs?.defaultCurrencyCode
      ? Promise.resolve({ data: { default_currency_code: options.refs.defaultCurrencyCode }, error: null })
      : supabase.from('companies').select('default_currency_code').eq('id',tenant.companyId).single()
  ]);
  if (registersRes.error) throw registersRes.error;
  if (employeesRes.error) throw employeesRes.error;
  if (companyRes.error) throw companyRes.error;
  const registerMap = new Map<string,any>((registersRes.data || []).map((r:any)=>[r.id,r]));
  const employeeMap = new Map<string,string>((employeesRes.data || []).map((e:any)=>[e.id,e.full_name]));
  const employeeUserMap = new Map<string,string>((employeesRes.data || []).filter((e:any)=>e.user_id).map((e:any)=>[e.id,e.user_id]));
  const defaultCurrencyCode = companyRes.data?.default_currency_code || 'CUP';

  const data: any[] = [];
  if (options.sinceIso) {
    // Turnos abiertos son imprescindibles para operar; el resto es ventana.
    const { data: page, error } = await supabase
      .from('cash_sessions')
      .select('*')
      .eq('company_id', tenant.companyId)
      .neq('status', 'voided')
      .or(`status.eq.open,opened_at.gte.${options.sinceIso}`)
      .order('opened_at', { ascending: false })
      .limit(options.sessionLimit ?? BOOTSTRAP_CASH_SESSIONS_LIMIT);
    if (error) throw error;
    data.push(...(page || []));
  } else {
    // Cash history is paginated as well; the previous 200-row cap made
    // older turns disappear from Reports while still existing in Supabase.
    const cashPageSize = 200;
    for (let from = 0; ; from += cashPageSize) {
      const { data: page, error } = await supabase
        .from('cash_sessions')
        .select('*')
        .eq('company_id', tenant.companyId)
        // Cancelled shifts are fully purged: keeping the `voided` row would show
        // them again in Reports and in the cash history.
        .neq('status', 'voided')
        .order('opened_at', { ascending: false })
        .range(from, from + cashPageSize - 1);
      if (error) throw error;
      if (!page?.length) break;
      data.push(...page);
      if (page.length < cashPageSize) break;
    }
  }

  const sessionIds=(data||[]).map((s:any)=>s.id).filter(Boolean);
  // Los movimientos se paginan por sesión: PostgREST corta en 1000 filas por
  // respuesta y un turno con muchas ventas en efectivo perdía movimientos.
  const movementsBySession=new Map<string, any[]>();
  if (options.movementSinceIso && options.movementLimit && options.movementLimit > 0) {
    // Ventana de arranque: una sola consulta acotada por fecha y filas.
    const { data: page, error } = await supabase.from('cash_movements').select('*')
      .eq('company_id', tenant.companyId)
      .gte('created_at', options.movementSinceIso)
      .order('created_at', { ascending: false })
      .limit(options.movementLimit);
    if (error) throw error;
    const sessionIdSet = new Set(sessionIds.map(String));
    for (const movement of page || []) {
      if (!sessionIdSet.has(String(movement.cash_session_id))) continue;
      const list = movementsBySession.get(movement.cash_session_id) || [];
      list.push(movement);
      movementsBySession.set(movement.cash_session_id, list);
    }
  }
  for(let i=0;i<(options.movementSinceIso && options.movementLimit ? 0 : sessionIds.length);i+=50){
    const batch=sessionIds.slice(i,i+50);
    for(let from=0;;from+=500){
      let mq = supabase.from('cash_movements').select('*')
        .eq('company_id',tenant.companyId).in('cash_session_id',batch)
        .order('created_at',{ascending:true});
      if (options.movementSinceIso) mq = mq.gte('created_at', options.movementSinceIso);
      const {data:page,error} = await mq.range(from,from+499);
      if(error) throw error;
      for(const movement of page||[]) {
        const list=movementsBySession.get(movement.cash_session_id)||[];
        list.push(movement);
        movementsBySession.set(movement.cash_session_id,list);
      }
      if(!page||page.length<500) break;
    }
  }
  // Perfiles: solo los auth-user de este tenant (abridores de turno y cuentas
  // enlazadas a empleados). Antes se leían 5000 perfiles globales, lo que
  // exponía nombres de otras empresas si la RLS de profiles era laxa.
  const profileMap=new Map<string,string>();
  if (options.includeProfiles !== false) {
    const profileIds=Array.from(new Set([
      ...(data||[]).flatMap((s:any)=>[s.opened_by,s.closed_by]),
      ...(employeesRes.data||[]).map((e:any)=>e.user_id)
    ].filter(Boolean).map(String)));
    for(let i=0;i<profileIds.length;i+=200){
      const {data:profiles}=await supabase.from('profiles').select('id,full_name').in('id',profileIds.slice(i,i+200));
      for(const p of profiles||[]) if(p?.id&&p.full_name) profileMap.set(p.id,p.full_name);
    }
  }

  return (data||[]).filter((s:any)=>{
    const reg=registerMap.get(s.cash_register_id);
    return !branchId || reg?.warehouse_id===branchId;
  }).map((s:any):CashRegisterSession=>({
    id:s.id,
    turnNumber:Number(s.turn_number)||undefined,
    branchId:registerMap.get(s.cash_register_id)?.warehouse_id || '',
    openedAt:s.opened_at,
    closedAt:s.closed_at || undefined,
    businessDate:typeof s.metadata?.businessDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.metadata.businessDate)
      ? s.metadata.businessDate
      : undefined,
    openingBalance:Number(s.opening_amount)||0,
    openingAmount:Number(s.opening_amount)||0,
    status:s.status || 'open',
    employeeId:s.employee_id || undefined,
    userId:employeeUserMap.get(s.employee_id) || s.employee_id || s.opened_by || '',
    workerName:(s.metadata?.workerName || employeeMap.get(s.employee_id) || profileMap.get(s.opened_by)) || undefined,
    workingEmployeeIds:Array.isArray(s.metadata?.workingEmployeeIds) && s.metadata.workingEmployeeIds.length
      ? s.metadata.workingEmployeeIds
      : (s.employee_id ? [employeeUserMap.get(s.employee_id) || s.employee_id] : (s.opened_by ? [s.opened_by] : [])),
    movements:(movementsBySession.get(s.id)||[]).map((m:any)=>({
      id:m.id,
      sessionId:s.id,
      type:['cash_in','income','ingreso','entrada','deposit'].includes(String(m.movement_type||'').toLowerCase()) ? 'income' : 'expense',
      amount:Math.abs(Number(m.amount)||0),
      currencyCode:m.currency_code||defaultCurrencyCode,
      description:m.note||'',
      date:m.created_at
    })),
    closingBalances:Array.isArray(s.metadata?.closingBalances)
      ? s.metadata.closingBalances
      : (s.physical_cash == null ? [] : [{method:'cash',amount:Number(s.physical_cash)||0,currencyCode:defaultCurrencyCode,exchangeRate:1}]),
    isForcedClose:Boolean(s.metadata?.isForcedClose),
    forcedCloseReason:s.metadata?.forcedCloseReason || undefined,
    discrepancyNote:s.metadata?.discrepancyNote || undefined,
    hasDiscrepancy:Boolean(s.metadata?.hasDiscrepancy),
    discrepancyDetails:Array.isArray(s.metadata?.discrepancyDetails)?s.metadata.discrepancyDetails:[],
    discrepancyDeductionApplied:Number(s.metadata?.discrepancyDeductionApplied)||0,
    deductedFromSalary:Boolean(s.metadata?.deductedFromSalary),
    aiDiagnostic:s.metadata?.aiDiagnostic || undefined,
    matchingProductsAnalysis:Array.isArray(s.metadata?.matchingProductsAnalysis)?s.metadata.matchingProductsAnalysis:[],
    auditStatus:s.metadata?.auditStatus || 'pending_review',
    auditNotes:s.metadata?.auditNotes || '',
    expectedBalance:s.metadata?.expectedBalance != null ? Number(s.metadata.expectedBalance) : (s.expected_cash == null ? undefined : Number(s.expected_cash)),
  }));
}

export async function pullOpenCashSessionsFromSupabase() {
  try {
    const tenant = await getActiveTenant();
    const supabase = getSupabase()!;
    const result = await supabase.rpc('palmyra_list_open_cash_sessions', { p_company_id: tenant.companyId });
    if (result.error) throw result.error;
    const rows: any[] = Array.isArray(result.data) ? result.data : [];
    const sessionIds = rows.map((row: any) => String(row.id || '')).filter(Boolean);

    // Un turno visible en línea debe quedar convertido en un snapshot local
    // utilizable sin red. El RPC devuelve la identidad básica, pero los
    // movimientos y las ventas viven en tablas separadas, por lo que los
    // descargamos expresamente por cash_session_id.
    const movementRes = sessionIds.length
      ? await supabase
          .from('cash_movements')
          .select('*')
          .eq('company_id', tenant.companyId)
          .in('cash_session_id', sessionIds)
          .order('created_at', { ascending: true })
      : { data: [], error: null } as any;
    if (movementRes.error) throw movementRes.error;

    // El turno abierto se reanuda con sus ventas, no con todo el historial.
    const transactions = sessionIds.length
      ? await loadSales(undefined, 400, sessionIds, { tenant })
      : [] as Transaction[];

    // También precargamos el inventario de las sucursales que tienen turnos
    // abiertos. Esto permite reanudar una caja en otro almacén y seguir
    // cobrando aunque la conexión vuelva a desaparecer inmediatamente después.
    const branchIds = Array.from(new Set(rows.map((row: any) => String(row.branch_id || '')).filter(Boolean)));
    const inventoryResults = await Promise.all(branchIds.map((branchId) => loadInventory(branchId, { tenant })));
    const inventory = inventoryResults.flat();

    const movementsBySession = new Map<string, any[]>();
    for (const movement of movementRes.data || []) {
      const list = movementsBySession.get(String(movement.cash_session_id)) || [];
      list.push(movement);
      movementsBySession.set(String(movement.cash_session_id), list);
    }

    const cashSessions: CashRegisterSession[] = rows.map((row: any) => ({
      id: row.id,
      turnNumber: Number(row.turn_number) || undefined,
      branchId: row.branch_id || '',
      openedAt: row.opened_at,
      closedAt: row.closed_at || undefined,
      openingBalance: Number(row.opening_amount) || 0,
      openingAmount: Number(row.opening_amount) || 0,
      status: row.status || 'open',
      employeeId: row.employee_id || undefined,
      userId: row.user_id || row.employee_id || row.opened_by || '',
      workerName: row.worker_name || 'Administrador',
      workingEmployeeIds: Array.isArray(row.working_employee_ids) ? row.working_employee_ids : [row.user_id || row.employee_id || row.opened_by].filter(Boolean),
      movements: (movementsBySession.get(String(row.id)) || []).map((m: any) => ({
        id: m.id,
        sessionId: row.id,
        type: ['cash_in', 'income', 'ingreso', 'entrada', 'deposit'].includes(String(m.movement_type || '').toLowerCase()) ? 'income' : 'expense',
        amount: Math.abs(Number(m.amount) || 0),
        currencyCode: m.currency_code || 'CUP',
        description: m.note || '',
        date: m.created_at
      })),
      closingBalances: Array.isArray(row.closing_balances) ? row.closing_balances : [],
      isForcedClose: Boolean(row.is_forced_close),
      hasDiscrepancy: Boolean(row.has_discrepancy),
      discrepancyDetails: Array.isArray(row.discrepancy_details) ? row.discrepancy_details : [],
      discrepancyDeductionApplied: Number(row.discrepancy_deduction_applied) || 0,
      auditStatus: row.audit_status || 'pending_review',
      auditNotes: row.audit_notes || '',
      expectedBalance: row.expected_cash == null ? undefined : Number(row.expected_cash),
    }));

    return { success: true as const, cashSessions, transactions, inventory };
  } catch (e: any) {
    return {
      success: false as const,
      cashSessions: [] as CashRegisterSession[],
      transactions: [] as Transaction[],
      inventory: [] as InventoryLevel[],
      message: e?.message || 'No se pudieron actualizar los turnos de caja'
    };
  }
}

type TransfersOptions = {
  client?: any;
  tenant?: TenantLike;
  /** Ventana: transferencias abiertas + creadas desde esta fecha. */
  sinceIso?: string;
  limit?: number;
  /** Nombres ya cargados en el catálogo: evita consultas repetidas. */
  refs?: {
    productNames?: Map<string, string>;
    warehouseNames?: Map<string, string>;
    variantNames?: Map<string, string>;
  };
};

export async function loadTransfers(branchId?: string, options: TransfersOptions = {}) {
  const tenant = (options.tenant || await getActiveTenant()) as TenantLike;
  const supabase = options.client || getSupabase()!;
  // Inventory-transfer reports use the full tenant history, not just the last
  // 500 parent operations. Page it explicitly so older warehouse movements do
  // not disappear from Reports after a business grows.
  const data: any[] = [];
  if (options.sinceIso) {
    const { data: page, error } = await supabase.from('transfers').select('*')
      .eq('company_id', tenant.companyId)
      // No cancelados siempre; el resto solo dentro de la ventana. El enum real
      // es posted|cancelled|in_transit|received: 'completed' no existe y hacía
      // fallar la sección entera con 22P02 en cada arranque.
      .or(`created_at.gte.${options.sinceIso},status.not.in.(cancelled)`)
      .order('created_at',{ascending:false})
      .limit(options.limit ?? BOOTSTRAP_TRANSFERS_LIMIT);
    if (error) throw error;
    data.push(...(page || []));
  } else {
    const pageSize = 500;
    for (let from = 0; ; from += pageSize) {
      let q=supabase.from('transfers').select('*').eq('company_id',tenant.companyId)
        .order('created_at',{ascending:false}).range(from,from+pageSize-1);
      if(branchId) q=q.or(`origin_warehouse_id.eq.${branchId},destination_warehouse_id.eq.${branchId}`);
      const {data:page,error}=await q;
      if(error) throw error;
      if(!page?.length) break;
      data.push(...page);
      if(page.length<pageSize) break;
    }
  }
  // Las páginas por offset pueden solaparse bajo escrituras concurrentes: la
  // misma fila puede venir en dos páginas. Se desduplica por id antes de
  // proyectar para que ninguna línea del historial aparezca dos veces.
  const parentsById = new Map<string, any>();
  for (const row of data) {
    if (row?.id && !parentsById.has(String(row.id))) parentsById.set(String(row.id), row);
  }
  const dedupedData = Array.from(parentsById.values());
  const scoped = branchId
    ? dedupedData.filter((t:any) => t.origin_warehouse_id === branchId || t.destination_warehouse_id === branchId)
    : dedupedData;
  const ids=scoped.map((t:any)=>t.id);
  if(!ids.length)return [] as InventoryTransfer[];
  const itemRowsById = new Map<string, any>();
  for (let i = 0; i < ids.length; i += 400) {
    const batch = ids.slice(i, i + 400);
    for (let from = 0; ; from += 500) {
      const {data:page,error}=await supabase.from('transfer_items').select('*').in('transfer_id',batch).order('id',{ascending:true}).range(from,from+499);
      if(error) throw error;
      if(!page?.length) break;
      for (const row of page) {
        if (row?.id && !itemRowsById.has(String(row.id))) itemRowsById.set(String(row.id), row);
      }
      if(page.length<500) break;
    }
  }
  const itemRows = Array.from(itemRowsById.values());
  const [productsRes,warehousesRes,variantsRes]=await Promise.all([
    options.refs?.productNames
      ? Promise.resolve({data: [], error: null})
      : supabase.from('products').select('id,name').eq('company_id',tenant.companyId),
    options.refs?.warehouseNames
      ? Promise.resolve({data: [], error: null})
      : supabase.from('warehouses').select('id,name').eq('company_id',tenant.companyId),
    options.refs?.variantNames
      ? Promise.resolve({data: [], error: null})
      : supabase.from('product_variants').select('id,name').eq('company_id',tenant.companyId)
  ]);
  if(productsRes.error)throw productsRes.error;if(warehousesRes.error)throw warehousesRes.error;if(variantsRes.error)throw variantsRes.error;
  const pMap=options.refs?.productNames || new Map<string,string>((productsRes.data||[]).map((p:any)=>[p.id,p.name]));
  const wMap=options.refs?.warehouseNames || new Map<string,string>((warehousesRes.data||[]).map((w:any)=>[w.id,w.name]));
  const vMap=options.refs?.variantNames || new Map<string,string>((variantsRes.data||[]).map((v:any)=>[v.id,v.name]));
  const itemsByTransfer = new Map<string, any[]>();
  for (const item of itemRows) {
    const list = itemsByTransfer.get(item.transfer_id) || [];
    list.push(item);
    itemsByTransfer.set(item.transfer_id, list);
  }
  const rows:InventoryTransfer[]=[];
  for(const t of scoped){
    const tis=itemsByTransfer.get(t.id)||[];
    for(const i of tis){
      rows.push({
        id:i.id,operationId:t.id,productId:i.product_id,productName:pMap.get(i.product_id)||'Producto',
        fromBranchId:t.origin_warehouse_id,fromBranchName:wMap.get(t.origin_warehouse_id)||'Origen',
        toBranchId:t.destination_warehouse_id,toBranchName:wMap.get(t.destination_warehouse_id)||'Destino',
        variantLabel:vMap.get(i.variant_id)||undefined,quantity:Number(i.quantity)||0,variants:[],
        date:t.created_at,userId:t.created_by||'',
        batchId:t.batch_id||undefined,
        // Misma normalización que el camino sano (cloudSync) y el almacén
        // local: posted → in_transit, received → completed. El mapeo legado
        // convertía posted en 'completed' y rompía la recepción en dos fases.
        status: normalizeTransferStatus(t.status)
      });
    }
  }
  return rows;
}

async function loadCustomers(options: { client?: any; tenant?: TenantLike; limit?: number } = {}) {
  const tenant = (options.tenant || await getActiveTenant()) as TenantLike;
  const supabase = options.client || getSupabase()!;
  // El tope de clientes es de negocio, pero PostgREST cortaba en 1000 aunque se
  // pidieran 2000: se pagina hasta el tope real en vez de aceptar la página.
  const total = Math.max(1, Math.trunc(options.limit ?? BOOTSTRAP_CUSTOMERS_LIMIT));
  const pageSize = Math.min(CLOUD_PAGE_SIZE, total);
  const data: any[] = [];
  for (let from = 0; from < total; from += pageSize) {
    const to = Math.min(from + pageSize, total) - 1;
    const { data: page, error } = await supabase
      .from('customers')
      .select('*')
      .eq('company_id', tenant.companyId)
      .eq('active', true)
      .order('name')
      .order('id', { ascending: true })
      .range(from, to);
    if (error) throw error;
    if (!Array.isArray(page) || !page.length) break;
    data.push(...page);
    if (page.length < pageSize) break;
  }
  return data.map((c:any):Customer=>({id:c.id,name:c.name||'',email:c.email||'',phone:c.phone||'',taxId:c.tax_id||''}));
}

type BanksOptions = {
  client?: any;
  tenant?: TenantLike;
  /** El historial bancario crece sin control: la ventana lo omite. */
  includeTransactions?: boolean;
  sinceIso?: string;
  transactionLimit?: number;
};

async function loadBanks(options: BanksOptions = {}) {
  const tenant = (options.tenant || await getActiveTenant()) as TenantLike;
  const supabase = options.client || getSupabase()!;
  const bankAccounts: any[] = [];
  const bankTransactions: any[] = [];
  const pageSize = 500;
  for (let from = 0; ; from += pageSize) {
    const {data,error}=await supabase.from('bank_accounts').select('*').eq('company_id',tenant.companyId)
      .eq('active',true).order('created_at',{ascending:false}).range(from,from+pageSize-1);
    if(error) throw error;
    if(!data?.length) break;
    bankAccounts.push(...data);
    if(data.length<pageSize) break;
  }
  if (options.includeTransactions !== false) {
    if (options.sinceIso || options.transactionLimit) {
      let q = supabase.from('bank_transactions').select('*').eq('company_id', tenant.companyId).order('created_at',{ascending:false});
      if (options.sinceIso) q = q.gte('created_at', options.sinceIso);
      const {data,error}=await q.limit(options.transactionLimit ?? 500);
      if(error) throw error;
      bankTransactions.push(...(data||[]));
    } else {
      for (let from = 0; ; from += pageSize) {
        const {data,error}=await supabase.from('bank_transactions').select('*').eq('company_id',tenant.companyId)
          .order('created_at',{ascending:false}).range(from,from+pageSize-1);
        if(error) throw error;
        if(!data?.length) break;
        bankTransactions.push(...data);
        if(data.length<pageSize) break;
      }
    }
  }
  return {
    bankCards:bankAccounts.map((x:any):BankCard=>({id:x.id,name:x.name,bank:x.bank_name,bankName:x.bank_name,cardHolder:'',lastFour:x.last_four,lastFourDigits:x.last_four,balance:Number(x.balance)||0,currency:x.currency_code||'USD',isActive:x.active!==false})),
    bankTransactions:bankTransactions.map((x:any):BankTransaction=>({
      id:x.id,
      cardId:x.bank_account_id,
      // Supabase stores the canonical ledger values credit/debit/transfer.
      // The UI intentionally keeps its existing vocabulary deposit/withdrawal.
      type:x.transaction_type==='credit'
        ? 'deposit'
        : x.transaction_type==='debit'
          ? 'withdrawal'
          : x.transaction_type==='transfer'
            ? 'withdrawal'
            : 'withdrawal',
      amount:Number(x.amount)||0,
      date:x.created_at,
      reference:x.reference||'',
      description:x.note||'',
      transactionId:x.reference_id||undefined
    }))
  };
}

type SuppliersOptions = {
  client?: any;
  tenant?: TenantLike;
  sinceIso?: string;
  orderLimit?: number;
  /** Filas de producto ya cargadas en el catálogo. */
  productRows?: any[];
};

async function loadSuppliersOrders(options: SuppliersOptions = {}) {
  const tenant = (options.tenant || await getActiveTenant()) as TenantLike;
  const supabase = options.client || getSupabase()!;
  let ordersQ = supabase.from('purchase_orders').select('*').eq('company_id',tenant.companyId).order('created_at',{ascending:false});
  if (options.sinceIso) ordersQ = ordersQ.gte('created_at', options.sinceIso);
  const [s,o] = await Promise.all([
    supabase.from('suppliers').select('*').eq('company_id',tenant.companyId).eq('active',true).order('name'),
    ordersQ.limit(options.orderLimit ?? 1000),
  ]);
  if(s.error)throw s.error;if(o.error)throw o.error;
  const orderIds=(o.data||[]).map((x:any)=>x.id).filter(Boolean);
  // Las líneas de compra superan las 1000 filas con un historial normal: sin
  // paginar, las órdenes más antiguas llegaban vacías.
  const i = orderIds.length
    ? await settlePaged((from, to) =>
        supabase.from('purchase_items').select('*').in('purchase_order_id', orderIds).order('id', { ascending: true }).range(from, to))
    : { ok: true, data: [], error: undefined } as { ok: boolean; data: any[]; error?: string };
  if (!i.ok) throw new Error(i.error);
  const productsRes=options.productRows
    ? {data: options.productRows, error: null}
    : await supabase.from('products').select('id,name').eq('company_id',tenant.companyId);
  if(productsRes.error)throw productsRes.error;
  const pMap=new Map<string,string>((productsRes.data||[]).map((p:any)=>[p.id,p.name]));
  const supplierMap=new Map<string,string>((s.data||[]).map((x:any)=>[x.id,x.name]));
  return {
    suppliers:(s.data||[]).map((x:any):Supplier=>({id:x.id,name:x.name||'',phone:x.phone||'',address:x.address||'',email:x.email||'',rating:Number(x.rating)||0,typeOfMerchandise:x.merchandise_type||''})),
    supplierOrders:(o.data||[]).map((x:any):SupplierOrder=>({
      id:x.id,supplierId:x.supplier_id,date:x.created_at,expectedDeliveryDate:x.expected_delivery_date||undefined,
      branchId:x.warehouse_id,total:Number(x.total)||0,
      // Postgres usa "ordered"; la UI mantiene "pending" para mostrar "Pendiente".
      status:x.status==='received'?'received':x.status==='cancelled'?'cancelled':'pending',
      transportDetails:x.transport_details||undefined,transportCost:Number(x.transport_cost)||0,
      items:(i.data||[]).filter((it:any)=>it.purchase_order_id===x.id).map((it:any)=>({productId:it.product_id,productName:pMap.get(it.product_id)||'Producto',quantity:Number(it.quantity)||0,cost:Number(it.unit_cost)||0}))
    }))
  };
}

/**
 * Proveedor archivado (active=false) tal y como lo devuelve la nube. El borrado
 * en la app es blando, así que estas filas existen pero ningún dispositivo las
 * ve: el arranque solo trae `active = true`. Esta lectura alimenta el panel de
 * recuperación de Proveedores y `archivedAt` guarda la marca de archivado.
 */
export interface ArchivedSupplier {
  id: string;
  name: string;
  phone: string;
  address?: string;
  email?: string;
  rating: number;
  typeOfMerchandise: string;
  archivedAt: string;
}

/**
 * Mapeo puro de una fila `suppliers` archivada al modelo de la app. Reutiliza la
 * misma convención que loadSuppliersOrders (línea de merchandising
 * `merchandise_type` -> `typeOfMerchandise`, `rating` numérico con relleno a 0)
 * y usa `updated_at` como el momento del archivado. Se exporta para poder
 * probarlo sin tocar la red.
 */
export function mapArchivedSupplierRow(x: any): ArchivedSupplier {
  return {
    id: x.id,
    name: x.name || '',
    phone: x.phone || '',
    address: x.address || '',
    email: x.email || '',
    rating: Number(x.rating) || 0,
    typeOfMerchandise: x.merchandise_type || '',
    archivedAt: x.updated_at || '',
  };
}

/**
 * Proveedores archivados (active=false) de la empresa activa, más recientes
 * primero y hasta 200 filas. Se resuelve el tenant igual que loadSuppliersOrders.
 *
 * El error se propaga a propósito (sin devolver []): el llamador lo muestra para
 * distinguir "no se pudo cargar" de "no hay archivados".
 */
export async function loadArchivedSuppliers(): Promise<ArchivedSupplier[]> {
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase no está configurado en este dispositivo.');
  const tenant = (await getActiveTenant()) as TenantLike;
  if (!tenant?.companyId) throw new Error('No se pudo resolver la empresa activa para recuperar proveedores.');
  const { data, error } = await supabase
    .from('suppliers')
    .select('*')
    .eq('company_id', tenant.companyId)
    .eq('active', false)
    .order('updated_at', { ascending: false })
    .limit(200);
  if (error) throw error;
  return (data || []).map(mapArchivedSupplierRow);
}

async function loadAllData(branchId?:string) {
  const catalog=await loadCatalog();
  const [inventory,transactions,cashSessions,transfers,customers,banks,extras,suppliersOrders]=await Promise.all([
    loadInventory(),
    // Reports must have the full sale history. A fixed 5,000-ticket ceiling silently
    // drops older product quantities/revenue even while those tickets remain in Supabase.
    loadSales(undefined,0),
    loadCashSessions(),
    loadTransfers(),
    loadCustomers(),
    loadBanks(),
    loadReturnsWarrantiesQuotesTimePayroll(),
    loadSuppliersOrders()  ]);
  const lastTurnNumber = cashSessions.reduce((m:number,s:any)=>Math.max(m,Number(s.turnNumber)||0),0);
  return {
    products:catalog.products,categories:catalog.categories,inventory,branches:catalog.branches,users:catalog.users,
    currencies:catalog.currencies,customers,bankCards:banks.bankCards,bankTransactions:banks.bankTransactions,
    transactions,cashSessions,transfers,warranties:extras.warranties,returns:extras.returns,quotes:extras.quotes,
    timeShifts:extras.timeShifts,salarySettlements:extras.salarySettlements,inventoryAudits:extras.audits,
    suppliers:suppliersOrders.suppliers,supplierOrders:suppliersOrders.supplierOrders,
    receiptConfig:catalog.receiptConfig,storeConfig:catalog.storeConfig,lastTurnNumber
  };
}

export type BootstrapOptions = {
  branchId?: string;
  now?: Date | string;
  /** Cliente inyectable (pruebas); sin él se usa getSupabase(). */
  supabase?: any;
  tenant?: TenantLike;
  /** Desactiva el usuario admin del contexto SaaS (pruebas sin red). */
  includeSaasUser?: boolean;
};

export type BootstrapSnapshot = {
  products: Product[];
  categories: Category[];
  inventory: InventoryLevel[];
  branches: Branch[];
  users: User[];
  currencies: any[];
  customers: Customer[];
  bankCards: BankCard[];
  bankTransactions: BankTransaction[];
  transactions: Transaction[];
  cashSessions: CashRegisterSession[];
  transfers: InventoryTransfer[];
  warranties: Warranty[];
  returns: ReturnItem[];
  quotes: Quote[];
  timeShifts: TimeShift[];
  salarySettlements: SalarySettlement[];
  inventoryAudits: InventoryAudit[];
  suppliers: Supplier[];
  supplierOrders: SupplierOrder[];
  receiptConfig: any;
  storeConfig: any;
  lastTurnNumber: number;
  window: { sinceIso: string; days: number; salesLimit: number; metrics: CloudPullMetrics };
};

export type BootstrapData = {
  data: BootstrapSnapshot;
  metrics: CloudPullMetrics;
  report: BootstrapReport;
};

type SectionOutcome<T> = {
  key: string;
  value: T;
  status: BootstrapSectionStatus;
};

/**
 * Ejecuta una sección de forma aislada. Un fallo devuelve el valor de relleno
 * (vacío) y un estado `ok:false`: la store conserva la caché de esa sección y
 * el resto del arranque continúa.
 */
async function runBootstrapSection<T>(
  key: string,
  label: string,
  work: () => Promise<T>,
  fallback: T,
  countRows: (value: T) => number = (value) => (Array.isArray(value) ? value.length : 1)
): Promise<SectionOutcome<T>> {
  const startedAt = Date.now();
  try {
    const value = await work();
    return { key, value, status: status(true, label, countRows(value), Date.now() - startedAt) };
  } catch (error) {
    const message = describeBootstrapError(error);
    // Cada sección informa con su nombre humano; nunca se propaga el error.
    console.warn(`[PALMYRA] Arranque: la sección «${label}» no se pudo descargar; se conserva la caché local.`, message);
    return {
      key,
      value: fallback,
      status: status(false, label, 0, Date.now() - startedAt, { error: message }),
    };
  }
}

/**
 * Arranque acotado: catálogo completo (pequeño) + ventana operativa reciente.
 * Nunca descarga historial completo, ni siquiera con `limit = 0`.
 *
 * Cada sección (almacenes, categorías, productos, clientes, proveedores,
 * bancos, ventas, turnos, traslados, extras, configuración) se resuelve por
 * separado: una tabla caída no vacía el resto. El informe viaja al merge para
 * que solo se reemplace la sección que realmente llegó.
 */
export async function loadBootstrapData(options: BootstrapOptions = {}): Promise<BootstrapData> {
  const metrics = createPullMetrics();
  const injected = Boolean(options.supabase);
  const tenant = (options.tenant || await getActiveTenant()) as TenantLike;
  const base = options.supabase || getSupabase();
  if (!base) throw new Error('Supabase no está configurado.');
  if (!tenant?.companyId) throw new Error('No se pudo resolver la empresa activa para el arranque.');

  const nowMs = (options.now ? new Date(options.now).getTime() : Date.now());
  const sinceIso = new Date((Number.isFinite(nowMs) ? nowMs : Date.now()) - BOOTSTRAP_WINDOW_DAYS * 86_400_000).toISOString();

  const catalogClient = createCountingClient(base, metrics, 'catalog');
  const windowClient = createCountingClient(base, metrics, 'window');

  // Catálogo y ajustes: secciones independientes (almacenes, categorías,
  // productos, equipo, monedas, configuración).
  const catalog = await loadCatalogSections({
    client: catalogClient,
    tenant,
    includeSaasUser: options.includeSaasUser ?? !injected,
  });
  const refs = catalog.refs;

  const sections: Record<string, BootstrapSectionStatus> = { ...catalog.sections };
  const errors = [...catalog.errors];
  const warnings = [...catalog.warnings];
  const detailErrors: Array<{ section: string; label: string; message: string }> = [];

  // Contactos primero: sus nombres alimentan los extras sin otra consulta.
  const customersOutcome = await runBootstrapSection<Customer[]>(
    'customers', 'Clientes',
    () => loadCustomers({ client: windowClient, tenant, limit: BOOTSTRAP_CUSTOMERS_LIMIT }),
    []
  );
  sections.customers = customersOutcome.status;
  const customers = customersOutcome.value;
  if (!customersOutcome.status.ok) {
    const entry = {
      section: 'customers',
      label: customersOutcome.status.label,
      message: customersOutcome.status.error || 'Error desconocido',
    };
    errors.push(entry);
    detailErrors.push(entry);
  }

  const productNameMap = () => new Map(refs.productRows.map((p:any) => [String(p.id), String(p.name)]));
  const warehouseNameMap = () => new Map(catalog.warehouses.map((w:any) => [String(w.id), String(w.name)]));

  const [inventoryOutcome, salesOutcome, cashOutcome, transfersOutcome, banksOutcome, extrasOutcome, suppliersOutcome] = await Promise.all([
    runBootstrapSection<InventoryLevel[]>('inventory', 'Inventario', () =>
      loadInventory(options.branchId, { client: windowClient, tenant, productRows: refs.productRows }), []),
    runBootstrapSection<Transaction[]>('sales', 'Ventas recientes', () =>
      loadSales(options.branchId, BOOTSTRAP_SALES_LIMIT, undefined, {
        client: windowClient,
        tenant,
        sinceIso,
        refs: {
          productMap: refs.productMap,
          variantMap: refs.variantMap,
          employeeNames: refs.employeeNames,
          defaultCurrencyCode: refs.defaultCurrencyCode,
        },
        childRowCap: BOOTSTRAP_SALE_CHILD_ROWS,
      }), []),
    runBootstrapSection<CashRegisterSession[]>('cashSessions', 'Turnos de caja', () =>
      loadCashSessions(options.branchId, {
        client: windowClient,
        tenant,
        sinceIso,
        sessionLimit: BOOTSTRAP_CASH_SESSIONS_LIMIT,
        movementSinceIso: sinceIso,
        movementLimit: BOOTSTRAP_CASH_MOVEMENTS_LIMIT,
        includeProfiles: false,
        refs: { employeeRows: refs.employeeRows, defaultCurrencyCode: refs.defaultCurrencyCode },
      }), []),
    runBootstrapSection<InventoryTransfer[]>('transfers', 'Transferencias', () =>
      loadTransfers(options.branchId, {
        client: windowClient,
        tenant,
        sinceIso,
        limit: BOOTSTRAP_TRANSFERS_LIMIT,
        refs: {
          productNames: productNameMap(),
          warehouseNames: warehouseNameMap(),
          variantNames: refs.variantMap,
        },
      }), []),
    // Las cuentas bancarias son catálogo; su historial se carga bajo demanda.
    runBootstrapSection<{ bankCards: BankCard[]; bankTransactions: BankTransaction[] }>(
      'banks', 'Bancos y cuentas',
      () => loadBanks({ client: windowClient, tenant, includeTransactions: false }),
      { bankCards: [], bankTransactions: [] },
      (value) => (value.bankCards?.length || 0) + (value.bankTransactions?.length || 0)
    ),
    runBootstrapSection<Awaited<ReturnType<typeof loadReturnsWarrantiesQuotesTimePayroll>>>(
      'extras', 'Devoluciones, garantías y nómina',
      () => loadReturnsWarrantiesQuotesTimePayroll({
        client: windowClient,
        tenant,
        sinceIso,
        limit: BOOTSTRAP_EXTRAS_LIMIT,
        itemsLimit: BOOTSTRAP_SALE_CHILD_ROWS,
        refs: {
          productNames: productNameMap(),
          customerNames: new Map(customers.map((c:any) => [String(c.id), String(c.name)])),
          employeeNames: refs.employeeNames,
        },
      }),
      { warranties: [], returns: [], quotes: [], timeShifts: [], salarySettlements: [], audits: [] } as any
    ),
    runBootstrapSection<{ suppliers: Supplier[]; supplierOrders: SupplierOrder[] }>(
      'suppliers', 'Proveedores y órdenes',
      () => loadSuppliersOrders({ client: windowClient, tenant, sinceIso, orderLimit: BOOTSTRAP_PURCHASE_ORDERS_LIMIT, productRows: refs.productRows }),
      { suppliers: [], supplierOrders: [] },
      (value) => (value.suppliers?.length || 0) + (value.supplierOrders?.length || 0)
    ),
  ]);

  for (const outcome of [inventoryOutcome, salesOutcome, cashOutcome, transfersOutcome, banksOutcome, extrasOutcome, suppliersOutcome]) {
    sections[outcome.key] = outcome.status;
    if (!outcome.status.ok) {
      const entry = { section: outcome.key, label: outcome.status.label, message: outcome.status.error || 'Error desconocido' };
      errors.push(entry);
      detailErrors.push(entry);
    }
  }

  const banks = banksOutcome.value;
  const extras = extrasOutcome.value;
  const suppliersOrders = suppliersOutcome.value;
  const cashSessions = cashOutcome.value;
  const lastTurnNumber = cashSessions.reduce((m:number,s:any)=>Math.max(m,Number(s.turnNumber)||0),0);
  const report: BootstrapReport = {
    ok: errors.length === 0,
    companyId: tenant.companyId,
    sinceIso,
    sections,
    errors,
    warnings,
  };
  if (errors.length) {
    console.warn(
      '[PALMYRA] Arranque parcial: ' +
      errors.map(entry => `${entry.label} (${entry.message})`).join('; ')
    );
  }
  for (const warning of warnings) console.warn('[PALMYRA] Arranque degradado: ' + warning);

  return {
    data: {
      products: catalog.products,
      categories: catalog.categories,
      inventory: inventoryOutcome.value,
      branches: catalog.branches,
      users: catalog.users,
      currencies: catalog.currencies,
      customers,
      bankCards: banks.bankCards,
      bankTransactions: banks.bankTransactions,
      transactions: salesOutcome.value,
      cashSessions,
      transfers: transfersOutcome.value,
      warranties: extras.warranties,
      returns: extras.returns,
      quotes: extras.quotes,
      timeShifts: extras.timeShifts,
      salarySettlements: extras.salarySettlements,
      inventoryAudits: extras.audits,
      suppliers: suppliersOrders.suppliers,
      supplierOrders: suppliersOrders.supplierOrders,
      receiptConfig: catalog.receiptConfig,
      storeConfig: catalog.storeConfig,
      lastTurnNumber,
      window: { sinceIso, days: BOOTSTRAP_WINDOW_DAYS, salesLimit: BOOTSTRAP_SALES_LIMIT, metrics },
    },
    metrics,
    report,
  };
}

export function clampHistoryLimit(limit?: number): number {
  const value = Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : HISTORY_PAGE_DEFAULT_LIMIT;
  return Math.min(HISTORY_PAGE_MAX_LIMIT, Math.max(1, value));
}

export type HistoryPageParams = {
  table: HistoryTable | string;
  beforeIso?: string | null;
  limit?: number;
  branchId?: string;
  supabase?: any;
  tenant?: TenantLike;
};

export type HistoryPage = {
  rows: any[];
  nextBefore: string | null;
  hasMore: boolean;
  cursorColumn: string;
};

/**
 * Página de historial por keyset (`created_at < beforeIso`), nunca por offset.
 * Solo tablas de la lista blanca.
 */
export async function loadHistoryPage(params: HistoryPageParams): Promise<HistoryPage> {
  const table = String(params.table);
  if (!(HISTORY_TABLES as readonly string[]).includes(table)) {
    throw new Error(`Tabla de historial no permitida: ${table}`);
  }
  const key = table as HistoryTable;
  const column = HISTORY_CURSOR_COLUMN[key];
  const limit = clampHistoryLimit(params.limit);
  const tenant = (params.tenant || await getActiveTenant()) as TenantLike;
  const supabase = params.supabase || getSupabase();
  if (!supabase) throw new Error('Supabase no está configurado.');

  let q = supabase.from(key).select('*').eq('company_id', tenant.companyId);
  if (key === 'sales' || key === 'cash_sessions') q = q.neq('status', 'voided');
  if (params.branchId && key === 'sales') q = q.eq('warehouse_id', params.branchId);
  if (params.beforeIso) q = q.lt(column, params.beforeIso);
  q = q.order(column, { ascending: false }).limit(limit + 1);

  const { data, error } = await q;
  if (error) throw error;
  const fetched: any[] = Array.isArray(data) ? data : [];
  const rows = fetched.slice(0, limit);
  const hasMore = fetched.length > limit;
  const last = rows[rows.length - 1];
  const nextBefore = last ? (typeof last[column] === 'string' ? last[column] : null) : null;
  return { rows, nextBefore, hasMore, cursorColumn: column };
}

/** Ventas (dominio) para el paginador de Reportes: keyset por created_at. */
export async function pullSalesHistoryPage(options: {
  beforeIso?: string | null;
  limit?: number;
  branchId?: string;
  supabase?: any;
  tenant?: TenantLike;
} = {}): Promise<{ transactions: Transaction[]; nextBefore: string | null; hasMore: boolean }> {
  const limit = clampHistoryLimit(options.limit);
  const tenant = (options.tenant || await getActiveTenant()) as TenantLike;
  const supabase = options.supabase || getSupabase();
  if (!supabase) throw new Error('Supabase no está configurado.');
  const transactions = await loadSales(options.branchId, limit + 1, undefined, {
    client: supabase,
    tenant,
    beforeIso: options.beforeIso ?? null,
  });
  const hasMore = transactions.length > limit;
  const page = hasMore ? transactions.slice(0, limit) : transactions;
  const last = page[page.length - 1];
  return { transactions: page, nextBefore: last?.date || null, hasMore };
}

export async function pullBranchInventoryFromSupabase(branchId?: string) {
  try { return { success:true, inventory:await loadInventory(branchId) }; }
  catch(e:any){ return {success:false,inventory:[],message:e?.message||'No se pudo actualizar el inventario'}; }
}

export async function pullTransferHistoryFromSupabase() {
  try { return {success:true,transfers:await loadTransfers()}; }
  catch(e:any){ return {success:false,transfers:[],message:e?.message||'No se pudo actualizar el historial de transferencias'}; }
}

export async function pullBankDataFromSupabase() {
  try { return {success:true,...await loadBanks()}; }
  catch(e:any){ return {success:false,bankCards:[],bankTransactions:[],message:e?.message||'No se pudieron actualizar las cuentas bancarias'}; }
}

export async function pullBranchOperationalDataFromSupabase(branchId:string, options?:{sessionId?:string;transactionLimit?:number;transferLimit?:number}) {
  try {
    const transactions=await loadSales(branchId,options?.transactionLimit||250);
    const cashSessions=(await loadCashSessions(branchId)).filter((s:any)=>!options?.sessionId || s.id===options.sessionId);
    const inventory=await loadInventory(branchId);
    const transfers=await loadTransfers(branchId);
    return {success:true,transactions,cashSessions,inventory,transfers};
  } catch(e:any){
    return {success:false,transactions:[],cashSessions:[],inventory:[],transfers:[],message:e?.message||'No se pudieron actualizar los datos operativos'};
  }
}

export async function pullGlobalCatalogDataFromSupabase() {
  try {
    const c=await loadCatalog();
    return {success:true,data:{branches:c.branches,categories:c.categories,products:c.products,users:c.users,currencies:c.currencies,receiptConfig:c.receiptConfig,storeConfig:c.storeConfig}};
  } catch(e:any){ return {success:false,message:e?.message||'No se pudo actualizar el catálogo remoto'}; }
}

export async function pullPosBootstrapFromSupabase(branchId?:string) {
  try {
    const { data, metrics, report } = await loadBootstrapData({ branchId });
    return {success:true,data,metrics,report};
  }
  catch(e:any){ return {success:false,data:null,metrics:null,report:null,message:e?.message||'No se pudo cargar PALMYRA'}; }
}

export async function pullAllFromSupabase():Promise<{data:any;result:SyncResult}> {
  try {
    const data=await loadAllData();
    const result:SyncResult={
      success:true,message:'Datos de PALMYRA cargados desde la empresa activa.',
      counts:{
        products:data.products.length,categories:data.categories.length,inventory:data.inventory.length,
        branches:data.branches.length,users:data.users.length,bankCards:data.bankCards.length,
        customers:data.customers.length,currencies:data.currencies.length,transactions:data.transactions.length,
        cashSessions:data.cashSessions.length
      }
    };
    return {data,result};
  } catch(e:any){
    return {data:null,result:{success:false,message:e?.message||'Error al sincronizar PALMYRA',errors:[e?.message||String(e)]}};
  }
}
