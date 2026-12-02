import { getAdminSupabase } from "./supabase";

export type PlatformCompany = {
  id: string;
  name: string;
  slug?: string | null;
  account_status?: string | null;
  active?: boolean | null;
  products?: number | null;
  employees?: number | null;
  warehouses?: number | null;
  created_at?: string | null;
  plan_code?: string | null;
  plan_name?: string | null;
  plan_status?: string | null;
  period_end?: string | null;
};

export type PlanRequest = {
  id: string;
  status?: string | null;
  company_id?: string | null;
  company_name?: string | null;
  company_status?: string | null;
  plan_code?: string | null;
  plan_name?: string | null;
  monthly_price?: number | null;
  billing_months?: number | null;
  quoted_amount?: number | null;
  quoted_currency?: string | null;
  payment_method?: string | null;
  payment_provider?: string | null;
  payer_abroad?: boolean | null;
  terms_version?: number | null;
  requested_at?: string | null;
  approved_at?: string | null;
  note?: string | null;
  contact_phone?: string | null;
  owner_email?: string | null;
};

export type PlatformOverview = {
  companies_total: number;
  companies_active: number;
  companies_suspended: number;
  companies_setup: number;
  companies_pending_payment: number;
  companies_new_30d: number;
  pending_plan_requests: number;
  mrr_usd: number;
  expiring_7d: number;
  open_invoices: number;
  open_invoice_amount: number;
  payments_30d_amount: number;
  payments_30d_count: number;
  support_open: number;
  support_in_progress: number;
  users_total: number;
  employees_total?: number;
  employees_new_30d?: number;
  invitations_pending?: number;
  device_links_active?: number;
  devices_active?: number;
  licenses_active?: number;
  staff_recent?: PlatformStaffEvent[];
};

export type PlatformSnapshot = {
  companies: PlatformCompany[];
  requests: PlanRequest[];
  overview: PlatformOverview;
};

export type PlatformPayment = {
  id: string;
  company_id: string;
  company_name: string;
  amount: number;
  currency: string;
  status: string;
  payment_method?: string | null;
  payment_provider?: string | null;
  reference?: string | null;
  manual_reference?: string | null;
  paid_at?: string | null;
  created_at: string;
  plan_code?: string | null;
};

export type PlatformPlan = {
  id: string;
  code: string;
  name: string;
  monthly_price: number;
  currency?: string | null;
  limits: Record<string, unknown>;
  features: Record<string, unknown>;
  active: boolean;
  discount_percent?: number | null;
  effective_price?: number | null;
};

export type PlatformCompanyDetail = {  company: {
    id: string;
    name: string;
    slug?: string | null;
    account_status?: string | null;
    active?: boolean | null;
    created_at?: string | null;
    currency?: string | null;
  };
  subscription: {
    plan_code?: string | null;
    plan_name?: string | null;
    monthly_price?: number | null;
    status?: string | null;
    starts_at?: string | null;
    current_period_start?: string | null;
    current_period_end?: string | null;
    trial_ends_at?: string | null;
    grace_ends_at?: string | null;
    cancelled_at?: string | null;
  } | null;
  counts: {
    products: number;
    employees: number;
    warehouses: number;
    employees_total?: number;
    employees_new_30d?: number;
    invitations_pending?: number;
    device_links_active?: number;
  };
  requests: Array<{
    id: string;
    status: string;
    plan_code?: string | null;
    plan_name?: string | null;
    billing_months?: number | null;
    quoted_amount?: number | null;
    quoted_currency?: string | null;
    payment_method?: string | null;
    requested_at: string;
    approved_at?: string | null;
    note?: string | null;
  }>;
  invoices: Array<{
    invoice_number: string;
    amount: number;
    currency: string;
    status: string;
    period_start?: string | null;
    period_end?: string | null;
    paid_at?: string | null;
    created_at: string;
  }>;
  payments: Array<{
    id: string;
    amount: number;
    currency: string;
    status: string;
    payment_method?: string | null;
    reference?: string | null;
    paid_at?: string | null;
    created_at: string;
  }>;
};

export type PlatformCompanyConsole = {
  company: {
    id: string;
    name: string;
    slug?: string | null;
    account_status?: string | null;
    active?: boolean | null;
    created_at?: string | null;
    updated_at?: string | null;
    currency?: string | null;
  };
  subscription: PlatformCompanyDetail["subscription"];
  plan: {
    code: string;
    name: string;
    limits: Record<string, unknown>;
    features: Record<string, unknown>;
  } | null;
  counts: {
    products: number;
    employees: number;
    warehouses: number;
    devices: number;
    employees_total?: number;
    employees_new_30d?: number;
    invitations_pending?: number;
    device_links_active?: number;
  };
  owner: { user_id: string; full_name?: string | null; email?: string | null; phone?: string | null } | null;
  members: Array<{
    user_id: string;
    full_name?: string | null;
    email?: string | null;
    phone?: string | null;
    is_owner?: boolean | null;
    status?: string | null;
    roles?: string | null;
    joined_at?: string | null;
    last_sign_in_at?: string | null;
  }>;
  invitations?: PlatformInvitation[];
  device_links?: PlatformDeviceLink[];
  devices_detail?: PlatformDeviceRow[];
  leases?: PlatformLeaseRow[];
  note: { text: string; updated_at?: string | null; updated_by?: string | null } | null;
};

export type PlatformAuditEntry = {
  id: string;
  actor_id?: string | null;
  actor_email?: string | null;
  action: string;
  target_company_id?: string | null;
  company_name?: string | null;
  target_request_id?: string | null;
  detail?: Record<string, unknown>;
  created_at: string;
};

/**
 * Reporte de manipulación de reloj (`public.clock_tamper_reports`).
 * No guarda datos personales: solo clase de anomalía, origen, magnitud y
 * fechas, con empresa, equipo y lease como contexto.
 */
export type PlatformClockTamperReport = {
  id: string;
  company_id: string;
  company_name?: string | null;
  device_id?: string | null;
  lease_id?: string | null;
  kind?: string | null;
  source?: string | null;
  skew_ms?: number | null;
  /** Contrato nuevo de `license-telemetry`; `kind/source` pueden venir nulos. */
  reason?: string | null;
  effective_now?: string | null;
  anchor?: string | null;
  app_version?: string | null;
  platform?: string | null;
  detail?: Record<string, unknown> | null;
  detected_at: string;
  created_at?: string | null;
};

export type PlatformSupportSettings = {
  whatsapp_number: string | null;
  support_email: string | null;
  privacy_url: string | null;
  facebook_url: string | null;
  whatsapp_channel_url: string | null;
};

export type PlatformAuthSettings = {
  mailer_autoconfirm: boolean;
  requireEmailConfirmation: boolean;
};

export type PlatformUser = {
  user_id: string;
  email?: string | null;
  full_name?: string | null;
  phone?: string | null;
  locale?: string | null;
  created_at?: string | null;
  last_sign_in_at?: string | null;
  email_confirmed?: boolean | null;
  is_platform_admin?: boolean | null;
  company_id?: string | null;
  company_name?: string | null;
  membership_status?: string | null;
  is_owner?: boolean | null;
  active_company_id?: string | null;
};

export type PlatformUserMembership = {
  company_id: string;
  company_name?: string | null;
  account_status?: string | null;
  is_owner?: boolean | null;
  status?: string | null;
  joined_at?: string | null;
};

export type PlatformUserEmployee = {
  id: string;
  company_name?: string | null;
  employee_code?: string | null;
  full_name?: string | null;
  active?: boolean | null;
  created_at?: string | null;
  role_name?: string | null;
  login_email?: string | null;
  has_account?: boolean;
};

export type PlatformEmployee = {
  id: string;
  employee_code?: string | null;
  full_name?: string | null;
  active: boolean;
  role_id?: string | null;
  role_name?: string | null;
  user_id?: string | null;
  has_account?: boolean;
  login_email?: string | null;
  compensation_type?: string | null;
  base_salary?: number | null;
  sales_percentage?: number | null;
  warehouse_ids?: string[] | null;
  warehouse_names?: string[] | null;
  has_pos_password?: boolean;
  created_at?: string | null;
  updated_at?: string | null;
};

export type PlatformStaffEvent = {
  kind: "employee_created" | "invitation_created" | "invitation_accepted" | "invitation_revoked" | "device_link_created" | "device_link_used" | "device_revoked";
  at: string;
  label: string;
  detail?: string | null;
  company_name?: string | null;
};

export type PlatformInvitation = {
  id: string;
  email?: string | null;
  status?: string | null;
  role_name?: string | null;
  created_at?: string | null;
  expires_at?: string | null;
  accepted_at?: string | null;
  accepted_email?: string | null;
  employee_name?: string | null;
};

export type PlatformDeviceLink = {
  id: string;
  employee_id?: string | null;
  employee_name?: string | null;
  created_at?: string | null;
  expires_at?: string | null;
  used_at?: string | null;
  used_by_device?: string | null;
  active?: boolean;
};

export type PlatformDeviceRow = {
  id: string;
  name?: string | null;
  user_id?: string | null;
  user_email?: string | null;
  last_seen_at?: string | null;
  active?: boolean;
  revoked_at?: string | null;
  revocation_reason?: string | null;
};

export type PlatformLeaseRow = {
  device_id: string;
  plan_code?: string | null;
  billing_months?: number | null;
  issued_at?: string | null;
  expires_at?: string | null;
  revoked_at?: string | null;
  revoked_reason?: string | null;
  active?: boolean;
};

export type PlatformUserDetail = {
  user: PlatformUser;
  memberships: PlatformUserMembership[];
  employees: PlatformUserEmployee[];
};

export type PlatformSupportRequest = {
  id: string;
  company_id: string;
  company_name: string;
  request_type: string;
  subject: string;
  message: string;
  contact_phone?: string | null;
  owner_email?: string | null;
  status: string;
  created_at: string;
  updated_at: string;
};

const ADMIN_ERRORS: Record<string, string> = {
  permission_denied: "Tu cuenta no tiene permisos de administración.",
  company_not_found: "La empresa ya no existe.",
  plan_request_not_found: "La solicitud ya no existe.",
  plan_request_not_pending: "La solicitud ya fue atendida.",
  plan_not_available: "El plan elegido no está disponible.",
  invalid_plan: "El plan elegido no es válido.",
  invalid_billing_months: "La duración debe ser 1, 3, 6 o 12 meses.",
  invalid_company_status: "El estado de empresa no es válido.",
  invalid_support_status: "El estado de soporte no es válido.",
  support_request_not_found: "La solicitud de soporte ya no existe.",
  received_amount_required: "Indica el importe que realmente recibiste.",
  manual_confirmation_reference_required: "La referencia del pago es obligatoria.",
  payment_amount_below_quote: "El importe recibido en USD es menor que la cotización de la solicitud.",
  payment_currency_mismatch: "La moneda no coincide con el método de pago elegido por la empresa.",
  legacy_payment_method_requires_review: "Es una solicitud antigua con método de pago no reconocido. Recházala y pide una nueva.",
  request_owner_no_longer_active: "El propietario de la empresa ya no está activo.",
  company_access_denied: "La empresa está suspendida: reactívala antes de aprobar un plan.",
  plan_warehouse_limit: "La empresa supera el límite de almacenes de ese plan.",
  plan_product_limit: "La empresa supera el límite de productos de ese plan.",
  plan_employee_limit: "La empresa supera el límite de empleados de ese plan.",
  invalid_company_name: "El nombre debe tener entre 2 y 120 caracteres.",
  invalid_company_slug: "El identificador solo admite minúsculas, números y guiones (2–61 caracteres).",
  company_slug_taken: "Ese identificador ya lo usa otra empresa.",
  invalid_currency: "La moneda debe ser CUP, USD, MLC o EUR.",
  subscription_not_found: "La empresa no tiene suscripción configurada.",
  invalid_subscription_status: "El estado de suscripción no es válido.",
  trial_end_required: "Una suscripción en prueba necesita fecha de fin de prueba.",
  period_end_required: "Una suscripción activa de pago necesita fecha de fin de período.",
  invalid_subscription_dates: "El fin de prueba no puede ser posterior al fin del período.",
  invalid_grace_date: "La gracia no puede terminar antes del fin del período.",
  user_not_found: "El usuario ya no existe.",
};

export function adminErrorMessage(error: unknown, fallback = "No se pudo completar la operación.") {
  const message = String((error as any)?.message ?? error ?? "");
  const code = String((error as any)?.code ?? "");
  if (ADMIN_ERRORS[message]) return ADMIN_ERRORS[message];
  if (code === "PGRST202" || /could not find the function|schema cache/i.test(message)) {
    return "Falta aplicar la actualización de la base de datos para esta función administrativa.";
  }
  if (/jwt expired|invalid jwt|jwt is expired|token has expired|refresh_token_not_found|session_not_found/i.test(message)) {
    return "Tu sesión expiró. Vuelve a iniciar sesión para continuar.";
  }
  if (code === "PGRST301" || code === "401") {
    return "Tu sesión expiró o no tiene permisos. Vuelve a iniciar sesión.";
  }
  if (/failed to fetch|network|load failed|timeout|tardó demasiado/i.test(message)) {
    return "No se pudo conectar con Supabase. Revisa tu conexión.";
  }
  return message || fallback;
}

function withTimeout<T>(promise: PromiseLike<T>, ms = 20_000, label = "La consulta"): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} tardó demasiado. Revisa tu conexión.`)), ms);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function assertPlatformAdmin() {
  const supabase = getAdminSupabase();
  // getSession lee la sesión local; getUser añadía una petición de red antes de
  // cada RPC y duplicaba la latencia de todo el panel.
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  if (!data.session?.user) throw new Error("Tu sesión expiró. Vuelve a iniciar sesión.");
  // La autorización real vive en la base de datos/RPC.
  // El frontend nunca decide quién es Super Admin por metadata local.
  return supabase;
}

async function rpcArray<T>(name: string, args: Record<string, unknown> = {}): Promise<T[]> {
  const supabase = await assertPlatformAdmin();
  const { data, error } = await withTimeout(supabase.rpc(name, args), 20_000, "La consulta administrativa");
  if (error) throw new Error(adminErrorMessage(error));
  return Array.isArray(data) ? (data as T[]) : [];
}

export async function loadPlatformSnapshot(): Promise<PlatformSnapshot> {
  const supabase = await assertPlatformAdmin();
  const [companies, requests, overview] = await withTimeout(Promise.all([
    supabase.rpc("get_platform_companies"),
    supabase.rpc("get_pending_plan_requests", { p_status: "pending", p_limit: 200 }),
    supabase.rpc("get_platform_overview"),
  ]), 25_000, "La carga del panel");
  if (companies.error) throw new Error(adminErrorMessage(companies.error));
  if (requests.error) throw new Error(adminErrorMessage(requests.error));
  if (overview.error) throw new Error(adminErrorMessage(overview.error));
  return {
    companies: (companies.data || []) as PlatformCompany[],
    requests: (requests.data || []) as PlanRequest[],
    overview: (overview.data || {}) as PlatformOverview,
  };
}

export function loadPlanRequests(status: "pending" | "approved" | "rejected" | "cancelled" | "all" = "pending") {
  return rpcArray<PlanRequest>("get_pending_plan_requests", { p_status: status, p_limit: 200 });
}

export function loadBillingPayments(limit = 100) {
  return rpcArray<PlatformPayment>("get_platform_billing_payments", { p_limit: limit });
}

export function loadAdminAudit(limit = 150, companyId?: string) {
  return rpcArray<PlatformAuditEntry>("get_platform_admin_audit", { p_limit: limit, p_company_id: companyId || null });
}

/** Tabla de telemetría de reloj (solo lectura para el panel). */
const CLOCK_TAMPER_REPORTS_TABLE = "clock_tamper_reports";
const CLOCK_TAMPER_COLUMNS =
  "id, company_id, device_id, lease_id, kind, source, skew_ms, reason, effective_now, anchor, app_version, platform, detail, detected_at, created_at";

/**
 * Reportes recientes de manipulación de reloj.
 *
 * Camino esperado: RPC `get_platform_clock_tamper_reports` (con nombre de
 * empresa y autorización de plataforma). Mientras el backend no la exponga, se
 * intenta la lectura directa de la tabla por el cliente admin; para que eso
 * funcione en producción hace falta una política RLS de SELECT para
 * administradores de plataforma o la RPC mencionada. Sin ninguna de las dos,
 * el panel muestra un aviso claro en lugar de una lista vacía engañosa.
 */
export async function loadClockTamperReports(limit = 200): Promise<PlatformClockTamperReport[]> {
  const supabase = await assertPlatformAdmin();
  const rpc = await withTimeout(
    supabase.rpc("get_platform_clock_tamper_reports", { p_limit: limit }),
    20_000,
    "La telemetría de seguridad",
  );
  if (!rpc.error) return (Array.isArray(rpc.data) ? rpc.data : []) as PlatformClockTamperReport[];

  const code = String((rpc.error as { code?: unknown })?.code ?? "");
  const message = String((rpc.error as { message?: unknown })?.message ?? "");
  const missingFunction = code === "PGRST202" || /could not find the function|schema cache/i.test(message);
  if (!missingFunction) throw new Error(adminErrorMessage(rpc.error));

  const direct = await withTimeout(
    supabase
      .from(CLOCK_TAMPER_REPORTS_TABLE)
      .select(CLOCK_TAMPER_COLUMNS)
      .order("detected_at", { ascending: false })
      .limit(limit),
    20_000,
    "La telemetría de seguridad",
  );
  if (!direct.error) return (direct.data || []) as PlatformClockTamperReport[];
  throw new Error(
    "Falta habilitar la lectura de seguridad: aplica la función get_platform_clock_tamper_reports o una política RLS de lectura para administradores.",
  );
}

export function loadPlatformPlans() {
  return rpcArray<PlatformPlan>("get_platform_plans");
}

export async function setPlanDiscount(code: string, percent: number): Promise<void> {
  const supabase = await assertPlatformAdmin();
  const normalized = Math.max(0, Math.min(90, Math.round(Number(percent) || 0)));
  const { error } = await withTimeout(
    supabase.rpc("set_platform_plan_discount", { p_code: code, p_percent: normalized }),
    20_000,
    "El descuento del plan",
  );
  if (error) throw new Error(adminErrorMessage(error));
}

export function loadPlatformUsers(search?: string, limit = 200) {
  return rpcArray<PlatformUser>("get_platform_users", {
    p_search: search?.trim() || null,
    p_limit: limit,
  });
}

export async function loadPlatformUserDetail(userId: string): Promise<PlatformUserDetail> {
  const supabase = await assertPlatformAdmin();
  const { data, error } = await withTimeout(supabase.rpc("get_platform_user_detail", { p_user_id: userId }), 20_000, "La ficha del usuario");
  if (error) throw new Error(adminErrorMessage(error));
  const value = (data || {}) as Partial<PlatformUserDetail>;
  if (!value.user) throw new Error("No se encontró ese usuario.");
  return {
    user: value.user,
    memberships: Array.isArray(value.memberships) ? value.memberships : [],
    employees: Array.isArray(value.employees) ? value.employees : [],
  };
}

export async function loadCompanyDetail(companyId: string): Promise<PlatformCompanyDetail> {
  const supabase = await assertPlatformAdmin();
  const { data, error } = await withTimeout(supabase.rpc("get_platform_company_detail", { p_company_id: companyId }), 20_000, "La ficha de la empresa");
  if (error) throw new Error(adminErrorMessage(error));
  return data as PlatformCompanyDetail;
}

export async function loadCompanyConsole(companyId: string): Promise<PlatformCompanyConsole> {
  const supabase = await assertPlatformAdmin();
  const { data, error } = await withTimeout(supabase.rpc("get_platform_company_console", { p_company_id: companyId }), 20_000, "La consola de la empresa");
  if (error) throw new Error(adminErrorMessage(error));
  return data as PlatformCompanyConsole;
}

export async function loadPlatformCompanyEmployees(companyId: string, limit = 200, offset = 0): Promise<{ employees: PlatformEmployee[]; total: number }> {
  const supabase = await assertPlatformAdmin();
  const { data, error } = await withTimeout(
    supabase.rpc("get_platform_company_employees", {
      p_company_id: companyId,
      p_limit: limit,
      p_offset: offset,
    }),
    20_000,
    "La lista de empleados",
  );
  if (error) throw new Error(adminErrorMessage(error));
  const value = (data || {}) as Partial<{ employees: PlatformEmployee[]; total: number }>;
  return {
    employees: Array.isArray(value.employees) ? value.employees : [],
    total: typeof value.total === "number" ? value.total : 0,
  };
}

export async function loadPlatformCompanyStaffActivity(companyId: string, limit = 60): Promise<{ events: PlatformStaffEvent[] }> {
  const supabase = await assertPlatformAdmin();
  const { data, error } = await withTimeout(
    supabase.rpc("get_platform_company_staff_activity", {
      p_company_id: companyId,
      p_limit: limit,
    }),
    20_000,
    "La actividad de personal",
  );
  if (error) throw new Error(adminErrorMessage(error));
  const value = (data || {}) as Partial<{ events: PlatformStaffEvent[] }>;
  return { events: Array.isArray(value.events) ? value.events : [] };
}

export async function updateCompanyProfile(
  companyId: string,
  profile: { name: string; slug: string; currency: string },
) {
  const { data, error } = await getAdminSupabase().rpc("update_platform_company_profile", {
    p_company_id: companyId,
    p_name: profile.name.trim(),
    p_slug: profile.slug.trim().toLowerCase(),
    p_currency: profile.currency,
  });
  if (error) throw new Error(adminErrorMessage(error));
  return data;
}

export async function saveCompanyNote(companyId: string, note: string) {
  const { data, error } = await getAdminSupabase().rpc("set_platform_company_note", {
    p_company_id: companyId,
    p_note: note,
  });
  if (error) throw new Error(adminErrorMessage(error));
  return data;
}

export async function updateCompanySubscriptionDates(
  companyId: string,
  input: {
    status: string;
    trialEndsAt: string | null;
    currentPeriodEnd: string | null;
    graceEndsAt: string | null;
    note?: string;
  },
) {
  const { data, error } = await getAdminSupabase().rpc("set_platform_company_subscription_dates", {
    p_company_id: companyId,
    p_status: input.status,
    p_trial_ends_at: input.trialEndsAt,
    p_current_period_end: input.currentPeriodEnd,
    p_grace_ends_at: input.graceEndsAt,
    p_note: input.note?.trim() || null,
  });
  if (error) throw new Error(adminErrorMessage(error));
  return data as {
    ok: boolean;
    status: string;
    trial_ends_at?: string | null;
    current_period_end?: string | null;
    grace_ends_at?: string | null;
  };
}

export async function approveRequest(
  id: string,
  payment: { amount: number; currency: "CUP" | "USD"; reference: string },
) {
  const reference = payment.reference.trim();
  if (!Number.isFinite(payment.amount) || payment.amount <= 0) {
    throw new Error("Indica el importe realmente recibido.");
  }
  if (!reference) throw new Error("La referencia del pago es obligatoria.");
  const { data, error } = await getAdminSupabase().rpc("approve_plan_request_v3", {
    p_request_id: id,
    p_received_amount: payment.amount,
    p_received_currency: payment.currency,
    p_reference: reference,
  });
  if (error) throw new Error(adminErrorMessage(error));
  return data as { ok?: boolean; company_id: string; plan_name?: string; current_period_end?: string };
}

export async function rejectRequest(id: string, note: string) {
  const { data, error } = await getAdminSupabase().rpc("reject_plan_request", {
    p_request_id: id,
    p_note: note.trim() || null,
  });
  if (error) throw new Error(adminErrorMessage(error));
  return data;
}

export async function changeCompanyStatus(
  companyId: string,
  status: "active" | "suspended" | "setup" | "pending_payment",
) {
  const { data, error } = await getAdminSupabase().rpc("set_platform_company_status", {
    p_company_id: companyId,
    p_status: status,
  });
  if (error) throw new Error(adminErrorMessage(error));
  return data;
}

export async function setCompanyPlan(
  companyId: string,
  planCode: string,
  months = 1,
  note?: string,
) {
  const { data, error } = await getAdminSupabase().rpc("set_platform_company_plan_v2", {
    p_company_id: companyId,
    p_plan_code: planCode,
    p_months: planCode === "free" ? 0 : months,
    p_note: note?.trim() || null,
  });
  if (error) throw new Error(adminErrorMessage(error));
  return data as { ok: boolean; plan_name: string; months: number; current_period_end?: string | null };
}

export async function loadSupportSettings(): Promise<PlatformSupportSettings> {
  const supabase = await assertPlatformAdmin();
  const { data, error } = await supabase.rpc("get_platform_support_settings");
  if (error) throw new Error(adminErrorMessage(error));
  const value = (data || {}) as Record<string, unknown>;
  return {
    whatsapp_number: value.whatsapp_number ? String(value.whatsapp_number) : null,
    support_email: value.support_email ? String(value.support_email) : null,
    privacy_url: value.privacy_url ? String(value.privacy_url) : null,
    facebook_url: value.facebook_url ? String(value.facebook_url) : null,
    whatsapp_channel_url: value.whatsapp_channel_url ? String(value.whatsapp_channel_url) : null,
  };
}

export async function saveSupportSettings(settings: PlatformSupportSettings): Promise<PlatformSupportSettings> {
  const supabase = await assertPlatformAdmin();
  const { data, error } = await supabase.rpc("set_platform_support_settings", {
    p_whatsapp_number: settings.whatsapp_number || null,
    p_support_email: settings.support_email || null,
    p_privacy_url: settings.privacy_url || null,
    p_facebook_url: settings.facebook_url || null,
    p_whatsapp_channel_url: settings.whatsapp_channel_url || null,
  });
  if (error) throw new Error(adminErrorMessage(error));
  const value = (data || {}) as Record<string, unknown>;
  return {
    whatsapp_number: value.whatsapp_number ? String(value.whatsapp_number) : null,
    support_email: value.support_email ? String(value.support_email) : null,
    privacy_url: value.privacy_url ? String(value.privacy_url) : null,
    facebook_url: value.facebook_url ? String(value.facebook_url) : null,
    whatsapp_channel_url: value.whatsapp_channel_url ? String(value.whatsapp_channel_url) : null,
  };
}

const PLATFORM_API_BASE = (import.meta.env.VITE_PALMYRA_API_URL || "https://palmyracrm.onrender.com").replace(/\/+$/, "");

async function platformAdminHeaders() {
  const supabase = await assertPlatformAdmin();
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  const token = data.session?.access_token;
  if (!token) throw new Error("La sesión administrativa no está disponible.");
  return { Authorization: `Bearer ${token}` };
}

async function readPlatformAuthSettings(response: Response): Promise<PlatformAuthSettings> {
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(adminErrorMessage(payload?.error || "No se pudo actualizar la confirmación de correo."));
  return payload as PlatformAuthSettings;
}

export async function loadPlatformAuthSettings(): Promise<PlatformAuthSettings> {
  const response = await fetch(`${PLATFORM_API_BASE}/api/platform-auth-settings`, {
    headers: await platformAdminHeaders(),
    cache: "no-store",
  });
  return readPlatformAuthSettings(response);
}

export async function setPlatformEmailConfirmationRequired(required: boolean): Promise<PlatformAuthSettings> {
  const response = await fetch(`${PLATFORM_API_BASE}/api/platform-auth-settings`, {
    method: "POST",
    headers: { ...(await platformAdminHeaders()), "Content-Type": "application/json" },
    body: JSON.stringify({ requireEmailConfirmation: required }),
  });
  return readPlatformAuthSettings(response);
}

export async function loadSupportRequests(status?: string): Promise<PlatformSupportRequest[]> {
  return rpcArray<PlatformSupportRequest>("get_platform_support_requests", {
    p_status: status || "all",
    p_limit: 200,
  });
}

export async function setSupportRequestStatus(
  requestId: string,
  status: "open" | "in_progress" | "resolved" | "closed",
) {
  const { data, error } = await getAdminSupabase().rpc("set_platform_support_request_status", {
    p_request_id: requestId,
    p_status: status,
  });
  if (error) throw new Error(adminErrorMessage(error));
  return data;
}
