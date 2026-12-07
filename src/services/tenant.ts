import type { SupabaseClient } from '@supabase/supabase-js';

import { getSupabase } from '../lib/supabase';
import { getCachedSaaSContext } from './offlineAuthContext';
import { getPalmyraLocalScope } from './localScope';
import { isBrowserOffline, isTransientNetworkError } from './offlineNetwork';

export interface ActiveTenant {
  companyId: string;
  authUserId: string;
  defaultCurrencyCode: string;
}

let cached: ActiveTenant | null = null;
// Arranque, POS, reportes y pagos piden el tenant a la vez. Una sola
// verificación en vuelo evita ráfagas de getUser/renovación que, en móviles,
// pueden consumir el refresh token y tumbar una sesión por lo demás válida.
let inFlight: Promise<ActiveTenant> | null = null;
let clientOverride: SupabaseClient | null | undefined;

function tenantClient(): SupabaseClient | null {
  return clientOverride === undefined ? getSupabase() : clientOverride;
}

/** Solo pruebas unitarias: inyecta un cliente falso y limpia el tenant memorizado. */
export function setActiveTenantClientForTests(client: SupabaseClient | null): void {
  clientOverride = client;
  cached = null;
  inFlight = null;
}

function readCachedTenant(expectedUserId?: string | null): ActiveTenant | null {
  const scope = getPalmyraLocalScope();
  if (!scope?.userId || !scope.companyId) return null;
  if (expectedUserId && scope.userId !== expectedUserId) return null;
  const context = getCachedSaaSContext(scope.userId);
  if (!context || context.authUserId !== scope.userId || context.companyId !== scope.companyId) return null;
  if (!context.companyId) return null;
  return {
    companyId: context.companyId,
    authUserId: context.authUserId,
    defaultCurrencyCode: context.company?.default_currency_code || 'USD'
  };
}

export function clearActiveTenant() {
  cached = null;
  inFlight = null;
}

/**
 * 429/5xx de la API de Auth significan servidor saturado o reiniciando, no una
 * credencial inválida. Se tratan aparte para no confundirlos con un cierre de
 * sesión real.
 */
function isAuthServerUnavailable(error: unknown): boolean {
  if (!error) return false;
  const value = error as { status?: unknown; statusCode?: unknown; code?: unknown };
  const status = Number(value.status ?? value.statusCode ?? 0);
  const code = Number(value.code ?? 0);
  return (
    isTransientNetworkError(error) ||
    status === 429 ||
    (status >= 500 && status < 600) ||
    code === 429 ||
    (code >= 500 && code < 600)
  );
}

async function resolveActiveTenant(forceRefresh: boolean): Promise<ActiveTenant> {
  const supabase = tenantClient();
  if (!supabase) {
    const localTenant = readCachedTenant();
    if ((isBrowserOffline() || getPalmyraLocalScope()?.offlineSession === true) && localTenant) return (cached = localTenant);
    throw new Error('Supabase no está configurado.');
  }

  let authUserId: string | null = null;
  let authRequestError: unknown = null;
  try {
    const { data: authData, error: authError } = await supabase.auth.getUser();
    if (!authError && authData.user) authUserId = authData.user.id;
    else authRequestError = authError;
  } catch (error) {
    authRequestError = error;
  }

  if (!authUserId) {
    // getUser() valida el token contra el servidor. En un móvil que estuvo
    // suspendido horas el access token puede estar caducado aunque la sesión
    // guardada siga siendo renovable: getSession() dispara la renovación y
    // luego reintentamos la validación antes de declarar que falta la sesión.
    let sessionUserId: string | null = null;
    try {
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      if (sessionError && !authRequestError) authRequestError = sessionError;
      sessionUserId = sessionData.session?.user?.id || null;
    } catch (sessionError) {
      if (!authRequestError) authRequestError = sessionError;
    }
    if (sessionUserId) {
      try {
        const { data: retryData, error: retryError } = await supabase.auth.getUser();
        if (!retryError && retryData.user) authUserId = retryData.user.id;
        else if (retryError) authRequestError = retryError;
      } catch (retryError) {
        authRequestError = retryError;
      }
    }
  }

  if (!authUserId && (isBrowserOffline() || getPalmyraLocalScope()?.offlineSession === true || isTransientNetworkError(authRequestError))) {
    // Offline: usar exclusivamente la empresa/usuario que figura como alcance
    // activo. Nunca elegir "la caché más reciente" entre varias empresas.
    const localTenant = readCachedTenant();
    if (localTenant) return (cached = localTenant);
  }

  if (!authUserId) {
    // Continuidad local: si el arranque ya validó este equipo (alcance
    // empresa+usuario con contexto cacheado), una validación remota fallida no
    // debe bloquear caja ni reportes con un "inicia sesión" que no corresponde.
    // Las escrituras seguirán fallando/encolándose hasta que la sesión vuelva.
    const localTenant = readCachedTenant();
    if (localTenant) {
      console.warn('[PALMYRA] No se pudo validar la sesión cloud; se mantiene el alcance local verificado.', authRequestError);
      return (cached = localTenant);
    }
    throw new Error('Debes iniciar sesión para acceder a la empresa.');
  }

  // El tenant cacheado es global al módulo. Nunca reutilizarlo si la sesión de
  // Supabase cambió (por ejemplo, al entrar con una cuenta de empleado).
  if (cached && !forceRefresh && cached.authUserId === authUserId) return cached;

  const authDataUserId = authUserId;

  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('active_company_id')
    .eq('id', authDataUserId)
    .maybeSingle();
  if (profileError) {
    if (isBrowserOffline() || getPalmyraLocalScope()?.offlineSession === true || isAuthServerUnavailable(profileError)) {
      const localTenant = readCachedTenant(authDataUserId);
      if (localTenant) return (cached = localTenant);
    }
    throw profileError;
  }

  let companyId = profile?.active_company_id || null;
  if (!companyId) {
    const { data: membership, error: membershipError } = await supabase
      .from('company_memberships')
      .select('company_id')
      .eq('user_id', authDataUserId)
      .eq('status', 'active')
      .order('joined_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    if (membershipError) {
      if (isBrowserOffline() || getPalmyraLocalScope()?.offlineSession === true || isAuthServerUnavailable(membershipError)) {
        const localTenant = readCachedTenant(authDataUserId);
        if (localTenant) return (cached = localTenant);
      }
      throw membershipError;
    }
    companyId = membership?.company_id || null;
  }

  if (!companyId) throw new Error('Tu cuenta todavía no tiene una empresa configurada.');

  const { data: company, error: companyError } = await supabase
    .from('companies')
    .select('id,default_currency_code')
    .eq('id', companyId)
    .maybeSingle();
  if (companyError) {
    if (isBrowserOffline() || getPalmyraLocalScope()?.offlineSession === true || isAuthServerUnavailable(companyError)) {
      const localTenant = readCachedTenant(authDataUserId);
      if (localTenant) return (cached = localTenant);
    }
    throw companyError;
  }
  if (!company) throw new Error('La empresa activa no existe.');

  cached = {
    companyId: company.id,
    authUserId: authDataUserId,
    defaultCurrencyCode: company.default_currency_code || 'USD'
  };
  return cached;
}

export async function getActiveTenant(forceRefresh = false): Promise<ActiveTenant> {
  if (inFlight) return inFlight;
  const run = resolveActiveTenant(forceRefresh);
  inFlight = run;
  try {
    return await run;
  } finally {
    if (inFlight === run) inFlight = null;
  }
}

export async function getEmployeeForIdentity(identityId?: string | null) {
  const tenant = await getActiveTenant();
  const supabase = getSupabase()!;
  const id = identityId || tenant.authUserId;

  const { data } = await supabase
    .from('employees')
    .select('id,full_name,base_salary,active,user_id,employee_code,role_id')
    .eq('company_id', tenant.companyId)
    .eq('active', true)
    .or(`id.eq.${id},user_id.eq.${id}`)
    .limit(1)
    .maybeSingle();

  return data || null;
}
