import type { User } from '../types';
import { getSupabase } from '../lib/supabase';
import { slugifyCompany, type PlanCode } from '../config/saas';
import { setPalmyraLocalScope, clearPalmyraLocalScope, getPalmyraLocalScope } from './localScope';
import { clearActiveTenant } from './tenant';
import { cacheSaaSContext, clearCachedSaaSContext, getCachedSaaSContext } from './offlineAuthContext';
import { forgetOfflineSaaSCredential } from './offlineSaaSAuth';
import { syncOfflinePosCredentials } from './offlinePosAuth';
import { isBrowserOffline, isTransientNetworkError } from './offlineNetwork';

export interface SaaSContext {
  authUserId: string;
  user: User;
  companyId: string | null;
  company: { id: string; name: string; slug: string; account_status: string; default_currency_code: string } | null;
  membershipStatus: string | null;
  isOwner: boolean;
  deviceActive: boolean;
  roleKey: string;
  warehouseIds: string[];
  subscription: {
    id: string;
    status: string;
    planCode: string;
    planName: string;
    limits: { warehouses?: number; employees?: number; products?: number; reports?: string; support?: string };
    currentPeriodEnd?: string | null;
    trialEndsAt?: string | null;
    graceEndsAt?: string | null;
  } | null;
}

const mapRole = (key: string): 'admin' | 'employee' => key === 'admin' ? 'admin' : 'employee';

const PRODUCTION_APP_URL = (import.meta.env.VITE_APP_ORIGIN as string | undefined)?.trim() || 'https://palmyracrm.onrender.com';

/**
 * Origen público para enlaces que viajan por correo o WhatsApp. Nunca debe ser
 * localhost, una IP de LAN ni 127.0.0.1: quien abre el enlace puede estar en
 * otro equipo u otra red. Se puede sobreescribir con VITE_APP_ORIGIN.
 */
export function getPalmyraPublicUrl(path = '') {
  const pathname = path && path.startsWith('/') ? path : path ? `/${path}` : '';
  return `${PRODUCTION_APP_URL.replace(/\/$/, '')}${pathname}`;
}

function getPalmyraAuthUrl(path: string) {
  return getPalmyraPublicUrl(path);
}

export async function signUpSaaSAccount(fullName: string, email: string, password: string, redirectPath = "/auth") {
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase no está configurado.');
  return supabase.auth.signUp({
    email: email.trim().toLowerCase(),
    password,
    options: {
      data: { full_name: fullName.trim(), product: 'PALMYRA POS' },
      emailRedirectTo: getPalmyraAuthUrl(redirectPath)
    }
  });
}

export async function resendSaaSSignupConfirmation(email: string) {
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase no está configurado.');
  return supabase.auth.resend({
    type: 'signup',
    email: email.trim().toLowerCase(),
    options: { emailRedirectTo: getPalmyraAuthUrl('/auth') }
  });
}

export async function signInSaaSAccount(email: string, password: string) {
  clearActiveTenant();
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase no está configurado.');
  return supabase.auth.signInWithPassword({
    email: email.trim().toLowerCase(),
    password
  });
}

export interface SignOutSaaSOptions {
  /**
   * Borra el verificador offline y el contexto cacheado de este equipo.
   * Solo debe usarse cuando el acceso ya no es legítimo: dispositivo revocado
   * en el servidor o contraseña restablecida. Un cierre de sesión normal los
   * conserva para volver a entrar sin conexión con la misma contraseña.
   */
  forgetOfflineAccess?: boolean;
}

export async function signOutSaaSAccount(options: SignOutSaaSOptions = {}) {
  clearActiveTenant();
  const forgetOfflineAccess = options.forgetOfflineAccess === true;
  const scopeUserId = getPalmyraLocalScope()?.userId || null;
  const supabase = getSupabase();
  if (!supabase) {
    if (forgetOfflineAccess) {
      clearCachedSaaSContext();
      if (scopeUserId) forgetOfflineSaaSCredential(scopeUserId);
    }
    clearPalmyraLocalScope();
    return;
  }

  const userIds = new Set<string>();
  if (scopeUserId) userIds.add(scopeUserId);
  try {
    const { data } = await supabase.auth.getSession();
    const userId = data.session?.user?.id || null;
    if (userId) userIds.add(userId);
  } catch {}

  // Logout is device-local: one phone must never revoke the other phones' cloud sessions.
  // The salted verifier and cached scope stay on this device so the same account
  // can sign back in offline with its password (the cached context expires on its own).
  if (forgetOfflineAccess) {
    for (const userId of userIds) {
      clearCachedSaaSContext(userId);
      forgetOfflineSaaSCredential(userId);
    }
  }
  try { await supabase.auth.signOut({ scope: 'local' }); } catch (error) {
    console.warn("[PALMYRA] Cierre de sesión remoto no disponible; se limpia la sesión local.", error);
  }
  clearPalmyraLocalScope();
  clearActiveTenant();
}

export async function getAuthenticatedUser() {
  const supabase = getSupabase();
  if (!supabase) return null;
  const { data, error } = await supabase.auth.getUser();
  if (error) return null;
  return data.user || null;
}

/**
 * Devuelve un almacén utilizable al propietario cuando todos quedaron
 * desactivados (por ejemplo, tras un reinicio de datos desde Ajustes).
 * Reactiva el último usado para conservar existencias e historial; si la
 * empresa no tiene ninguno, crea el principal. Esta recuperación es acotada a
 * la propia empresa y solo se ejecuta en el arranque del propietario.
 */
async function restoreOwnerWarehouse(supabase: any, companyId: string): Promise<string | null> {
  try {
    const { data: lastMovement } = await supabase
      .from('stock_movements')
      .select('warehouse_id')
      .eq('company_id', companyId)
      .order('occurred_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    const preferredId = lastMovement?.warehouse_id || null;

    const { data: warehouses, error: listError } = await supabase
      .from('warehouses')
      .select('id,active')
      .eq('company_id', companyId)
      .order('created_at', { ascending: true });
    if (listError) return null;

    const rows: any[] = warehouses || [];
    const target = rows.find((row) => row.id === preferredId) || rows[0] || null;
    if (target) {
      if (target.active === false) {
        const { error: activateError } = await supabase
          .from('warehouses')
          .update({ active: true })
          .eq('id', target.id)
          .eq('company_id', companyId);
        if (activateError) return null;
      }
      return target.id;
    }

    const { data: created, error: createError } = await supabase
      .from('warehouses')
      .insert({ company_id: companyId, code: 'ALM-01', name: 'Almacén principal', active: true })
      .select('id')
      .maybeSingle();
    if (createError) return null;
    return created?.id || null;
  } catch {
    return null;
  }
}

export async function loadSaaSContext(forceRefresh = false): Promise<SaaSContext | null> {
  const localScopeAtStart = getPalmyraLocalScope();
  const supabase = getSupabase();
  if (!supabase) {
    const cached = (isBrowserOffline() || localScopeAtStart?.offlineSession === true) && localScopeAtStart?.userId
      ? getCachedSaaSContext(localScopeAtStart.userId)
      : null;
    return cached;
  }

  // Arranque offline: usar inmediatamente el contexto cacheado y evitar
  // esperas de red antes de montar el CRM. El alcance activo determina empresa
  // y usuario para impedir mezclar sesiones multiempresa.
  if (isBrowserOffline()) {
    const cached = localScopeAtStart?.userId ? getCachedSaaSContext(localScopeAtStart.userId) : null;
    if (cached) return cached;
  }

  let fallbackUserId: string | null = localScopeAtStart?.userId || null;
  try {
  if (forceRefresh) {
    const { error: refreshError } = await supabase.auth.getSession();
    if (refreshError) throw refreshError;
  }

  let authUser: any = null;
  let authRequestError: unknown = null;
  try {
    const { data: authData, error: authError } = await supabase.auth.getUser();
    if (!authError) authUser = authData.user;
    else authRequestError = authError;
  } catch (error) {
    authRequestError = error;
  }

  if (!authUser && (isBrowserOffline() || localScopeAtStart?.offlineSession === true || isTransientNetworkError(authRequestError))) {
    const cachedUserId = localScopeAtStart?.userId || null;
    const cached = cachedUserId ? getCachedSaaSContext(cachedUserId) : null;
    if (cached) return cached;
    // A locally persisted Supabase session can help identify the same user,
    // but its tokens are not needed to authorize local-only operations.
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      authUser = sessionData.session?.user || null;
    } catch {}
  }
  if (!authUser) return null;
  fallbackUserId = authUser.id;

  // Evitamos relaciones embebidas de PostgREST durante el arranque.
  // Primero resolvemos membresía y luego empresa, rol y plan por separado.
  const [{ data: profile, error: profileError }, { data: memberships, error: membershipError }] = await Promise.all([
    supabase.from('profiles').select('full_name,phone,active_company_id').eq('id', authUser.id).maybeSingle(),
    supabase.from('company_memberships').select('company_id,is_owner,status,joined_at').eq('user_id', authUser.id).eq('status','active').order('joined_at',{ascending:true}).limit(10)
  ]);
  if ((profileError || membershipError) && (isBrowserOffline() || localScopeAtStart?.offlineSession === true || isTransientNetworkError(profileError || membershipError))) {
    const cached = getCachedSaaSContext(authUser.id);
    if (cached) return cached;
  }
  if (profileError) throw new Error(`No se pudo cargar el perfil de la cuenta: ${profileError.message}`);
  if (membershipError) throw new Error(`No se pudo verificar la membresía de la empresa: ${membershipError.message}`);

  const membershipRows: any[] = memberships || [];
  const profileCompanyId = profile?.active_company_id || null;
  const activeMembership = (profileCompanyId
    ? membershipRows.find(row => row.company_id === profileCompanyId) || membershipRows[0]
    : membershipRows[0]) || null;
  const fallbackMembership = activeMembership || membershipRows[0] || null;
  const companyId = activeMembership?.company_id || null;
  const membershipStatus = activeMembership?.status || fallbackMembership?.status || null;

  if (!companyId) {
    clearPalmyraLocalScope();
    return {
      authUserId: authUser.id,
      user: {
        id: authUser.id,
        name: profile?.full_name || authUser.user_metadata?.full_name || authUser.email || 'Administrador',
        email: authUser.email || '',
        role: 'admin',
        baseSalary: 0,
        permissions: [],
        isActive: true
      },
      companyId: null,
      company: null,
      membershipStatus,
      isOwner: Boolean(fallbackMembership?.is_owner),
      deviceActive: true,
      roleKey: 'admin',
      warehouseIds: [],
      subscription: null
    };
  }

  const [
    { data: company, error: companyError },
    { data: userRoleRow, error: userRoleError },
    { data: locations, error: locationsError },
    { data: employee, error: employeeError },
    { data: subscription, error: subscriptionError },
    { data: pendingPlanRequest, error: pendingPlanRequestError }
  ] = await Promise.all([
    supabase.from('companies').select('id,name,slug,account_status,default_currency_code').eq('id',companyId).maybeSingle(),
    supabase.from('user_roles').select('role_id').eq('user_id',authUser.id).eq('company_id',companyId).maybeSingle(),
    supabase.from('user_locations').select('warehouse_id,is_default').eq('user_id',authUser.id).eq('company_id',companyId).order('is_default',{ascending:false}),
    supabase.from('employees').select('id,full_name,base_salary,compensation_type,sales_percentage,active').eq('user_id',authUser.id).eq('company_id',companyId).maybeSingle(),
    supabase.from('subscriptions').select('id,status,plan_id,current_period_end,trial_ends_at,grace_ends_at').eq('company_id',companyId).order('updated_at',{ascending:false}).maybeSingle(),
    supabase.rpc('has_pending_plan_request', { p_company_id: companyId })
  ]);

  if (companyError || userRoleError || locationsError || employeeError || subscriptionError || pendingPlanRequestError) {
    if (isBrowserOffline() || localScopeAtStart?.offlineSession === true || isTransientNetworkError(companyError || userRoleError || locationsError || employeeError || subscriptionError || pendingPlanRequestError)) {
      const cached = getCachedSaaSContext(authUser.id);
      if (cached) return cached;
    }
  }
  if (companyError) throw new Error(`No se pudo cargar la empresa: ${companyError.message}`);
  if (!company) throw new Error('La empresa de la cuenta no existe en PALMYRA.');
  if (userRoleError) throw new Error(`No se pudo cargar el rol de acceso: ${userRoleError.message}`);
  if (locationsError) throw new Error(`No se pudieron cargar los almacenes autorizados: ${locationsError.message}`);
  if (employeeError) throw new Error(`No se pudo comprobar el usuario operativo: ${employeeError.message}`);
  if (subscriptionError) throw new Error(`No se pudo comprobar la suscripción: ${subscriptionError.message}`);
  if (pendingPlanRequestError) throw new Error(`No se pudo comprobar una solicitud de plan pendiente: ${pendingPlanRequestError.message}`);
  if (!subscription) throw new Error('La empresa existe, pero todavía no tiene una suscripción configurada.');

  const roleId = userRoleRow?.role_id || null;
  let roleKey = '';
  if (roleId) {
    const { data: roleRow, error: roleError } = await supabase.from('roles').select('key,name').eq('id',roleId).maybeSingle();
    if (roleError) throw new Error(`No se pudo cargar el rol: ${roleError.message}`);
    roleKey = roleRow?.key || '';
  }

  const isOwner = activeMembership?.is_owner === true;
  if (!roleKey) roleKey = isOwner ? 'admin' : 'employee';

  let warehouseIds = (locations || []).map((row:any) => row.warehouse_id).filter(Boolean);
  // Una ubicación puede apuntar a un almacén desactivado: sin este filtro la
  // lista salía no vacía, se saltaba la recuperación del propietario y el
  // arranque fallaba con «sin almacén autorizado».
  if (warehouseIds.length > 0) {
    const { data: activeRows, error: activeError } = await supabase
      .from('warehouses').select('id').eq('company_id',companyId).eq('active',true).in('id',warehouseIds);
    if (activeError) throw new Error(`No se pudieron comprobar los almacenes autorizados: ${activeError.message}`);
    const activeIds = new Set((activeRows || []).map((row:any) => row.id));
    warehouseIds = warehouseIds.filter((id: string) => activeIds.has(id));
  }
  if (warehouseIds.length === 0 && isOwner) {
    const { data: fallbackWarehouses, error: fallbackWarehouseError } = await supabase
      .from('warehouses').select('id').eq('company_id',companyId).eq('active',true).order('created_at',{ascending:true}).limit(1);
    if (fallbackWarehouseError) throw new Error(`No se pudieron localizar los almacenes de la empresa: ${fallbackWarehouseError.message}`);
    warehouseIds = (fallbackWarehouses || []).map((row:any)=>row.id).filter(Boolean);
  }
  // Un propietario no puede quedar fuera del sistema por no tener almacén activo:
  // basta con que los haya desactivado alguna vez (o que un reinicio de datos lo
  // hiciera) para que el arranque lo bloqueara sin salida. Se reactiva el último
  // almacén usado —conserva existencias e historial— o se crea uno principal.
  if (warehouseIds.length === 0 && isOwner) {
    const restored = await restoreOwnerWarehouse(supabase, companyId);
    if (restored) warehouseIds = [restored];
  }
  if (warehouseIds.length === 0) throw new Error('La cuenta no tiene un almacén autorizado para trabajar.');

  const permissionKeys: string[] = [];

  // El creador/propietario de la empresa es su Administrador maestro:
  // recibe todas las capacidades actualmente definidas en PALMYRA.
  if (isOwner && roleKey === 'admin') {
    const { data: allPermissionRows, error: allPermissionsError } = await supabase
      .from('permissions')
      .select('key')
      .order('key');
    if (allPermissionsError) throw new Error('No se pudieron cargar los permisos disponibles: ' + allPermissionsError.message);
    permissionKeys.push(...(allPermissionRows || []).map((row:any)=>row.key).filter(Boolean));
  } else if (roleId) {
    const { data: rolePermissionRows, error: rolePermissionError } = await supabase
      .from('role_permissions')
      .select('permission_id')
      .eq('role_id',roleId);
    if (rolePermissionError) throw new Error('No se pudieron cargar los permisos del rol: ' + rolePermissionError.message);
    const permissionIds = (rolePermissionRows || []).map((row:any)=>row.permission_id).filter(Boolean);
    if (permissionIds.length) {
      const { data: permissionRows, error: permissionsError } = await supabase
        .from('permissions')
        .select('id,key')
        .in('id',permissionIds);
      if (permissionsError) throw new Error('No se pudieron cargar los permisos: ' + permissionsError.message);
      permissionKeys.push(...(permissionRows || []).map((row:any)=>row.key).filter(Boolean));
    }
  }

  const granularPermissions = [...new Set(permissionKeys)];
  const permissions = granularPermissions.length > 0 ? granularPermissions : (roleKey === 'admin'
    ? ['pos.access','reports.view','inventory.manage','products.manage','customers.manage','employees.manage','suppliers.manage','settings.manage','roles.manage','cash.open','cash.close']
    : ['pos.access']);
  if (roleKey === 'admin') {
    if (!permissions.includes('cash.open')) permissions.push('cash.open');
    if (!permissions.includes('cash.close')) permissions.push('cash.close');
  }

  // El estado del dispositivo no debe impedir que el propietario entre al CRM.
  // El registro/activación se reintenta después desde App.tsx.
  const { data: deviceActiveData, error: deviceActiveError } = await supabase.rpc('is_current_device_active', { p_company_id: companyId });
  if (deviceActiveError) {
    console.warn('[PALMYRA] No se pudo comprobar el dispositivo durante el arranque; continuamos y lo reintentamos en segundo plano.', deviceActiveError);
  }
  const deviceActive = deviceActiveError ? true : deviceActiveData !== false;

  const user: User = {
    id: authUser.id,
    name: employee?.full_name || profile?.full_name || authUser.user_metadata?.full_name || authUser.email || 'Usuario',
    email: authUser.email || '',
    role: mapRole(roleKey),
    baseSalary: Number(employee?.base_salary) || 0,
    compensationType: employee?.compensation_type === 'sales_percentage' ? 'sales_percentage' : 'fixed_product',
    salesPercentage: Number(employee?.sales_percentage) || 0,
    permissions,
    isActive: employee?.active !== false,
    warehouseId: warehouseIds[0],
    allowedWarehouseIds: warehouseIds,
    branchId: warehouseIds[0],
    allowedBranches: warehouseIds
  };

  const { data: plan, error: planError } = await supabase
    .from('plans')
    .select('code,name,limits,features')
    .eq('id', subscription.plan_id)
    .maybeSingle();
  if (planError) throw new Error(`No se pudo cargar el plan de la empresa: ${planError.message}`);
  if (!plan) throw new Error('La suscripción existe, pero su plan no está disponible.');

  const trialEndsAt = subscription?.trial_ends_at || null;
  const currentPeriodEnd = subscription?.current_period_end || null;
  const graceEndsAt = subscription?.grace_ends_at || null;
  const nowMs = Date.now();
  const trialExpired = subscription?.status === 'trialing' && !!trialEndsAt && new Date(trialEndsAt).getTime() <= nowMs;
  const paidPeriodExpired = subscription?.status === 'active' && !!currentPeriodEnd && new Date(currentPeriodEnd).getTime() <= nowMs;
  const effectiveGraceEndsAt = graceEndsAt || ((trialExpired || paidPeriodExpired)
    ? new Date(new Date(trialEndsAt || currentPeriodEnd || nowMs).getTime() + 2 * 24 * 60 * 60 * 1000).toISOString()
    : null);
  const graceExpired = subscription?.status === 'past_due' && !!effectiveGraceEndsAt && new Date(effectiveGraceEndsAt).getTime() <= nowMs;
  const hasPendingPlanRequest = pendingPlanRequest === true;
  const expiredWithoutPendingRequest = graceExpired && !hasPendingPlanRequest;
  const effectiveCompany = company
    ? {
        ...company,
        // A pending upgrade gives the company a review grace period. The
        // current plan stays usable until approval or rejection.
        account_status: hasPendingPlanRequest && company.account_status !== 'suspended'
          ? 'active'
          : (company.account_status === 'active' && expiredWithoutPendingRequest)
            ? 'pending_payment'
            : company.account_status
      }
    : null;

  const context: SaaSContext = {
    authUserId: authUser.id,
    user,
    companyId,
    company: effectiveCompany,
    membershipStatus,
    isOwner,
    deviceActive,
    roleKey,
    warehouseIds,
    subscription: subscription && plan ? {
      id: subscription.id,
      status: subscription.status,
      planCode: plan.code,
      planName: plan.name,
      limits: plan.limits || {},
      currentPeriodEnd,
      trialEndsAt,
      graceEndsAt: effectiveGraceEndsAt
    } : null
  };

  cacheSaaSContext(context);
  // Before the company is taken offline, preload the authorized POS verifiers
  // that have been provisioned. This is best-effort and never blocks normal login.
  if (!isBrowserOffline() && (permissions.includes("employees.manage") || permissions.includes("pos.access"))) {
    void syncOfflinePosCredentials(companyId).catch((offlinePosError) => {
      console.info("[PALMYRA] El precargado de credenciales POS offline se reintentará.", offlinePosError);
    });
  }
  // Local storage is an offline enhancement, not a prerequisite for online
  // authentication. Quota/private-mode failures must never invalidate a
  // cloud-verified session or prevent the user from entering the CRM.
  try {
    setPalmyraLocalScope(authUser.id, companyId, false);
  } catch (storageError) {
    console.warn('[PALMYRA] No se pudo guardar el alcance de la sesión local; la sesión online sigue siendo válida.', storageError);
  }
  return context;
  } catch (error) {
    const scope = getPalmyraLocalScope();
    const userId = fallbackUserId || scope?.userId || null;
    const cached = userId ? getCachedSaaSContext(userId) : null;
    if (cached && (isBrowserOffline() || localScopeAtStart?.offlineSession === true || isTransientNetworkError(error))) {
      // Keep the last known-good company, role and warehouse scope while the
      // network is unavailable; never replace it with a partial response.
      return cached;
    }
    throw error;
  }
}

export async function createCompanyOnboarding(input: {
  name: string;
  warehouseName: string;
  employeeName?: string;
  employeeCode?: string;
  planCode: PlanCode;
  paymentMethod?: 'manual_cash' | 'manual_bank_transfer';
}) {
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase no está configurado.');

  const payload = {
    p_name: input.name.trim(),
    p_slug: slugifyCompany(input.name),
    p_country_code: 'CU',
    p_default_currency_code: 'CUP',
    p_timezone: 'America/Havana',
    p_warehouse_name: input.warehouseName.trim(),
    p_plan_code: input.planCode,
    p_employee_name: input.employeeName?.trim() || null,
    p_employee_code: input.employeeCode?.trim() || null
  };

  const { data, error } = await supabase.rpc('palmyra_onboard_company_with_payment_v2', {
    ...payload,
    p_payment_method: input.paymentMethod || 'manual_cash'
  });
  if (error) throw error;
  return data as {
    company_id: string;
    warehouse_id: string;
    employee_id?: string | null;
    subscription_id?: string | null;
    plan_code: string;
    current_period_end?: string | null;
    account_status: string;
    trial_ends_at?: string | null;
    request_id?: string | null;
    invoice?: unknown;
  };
}

export async function verifySaaSPosAccessPassword(companyId: string, userId: string, password: string) {
  const supabase = getSupabase();
  if (!supabase) throw new Error("Supabase no está configurado.");
  const { data, error } = await supabase.rpc("verify_pos_access_password", {
    p_company_id: companyId,
    p_user_id: userId,
    p_password: password
  });
  if (error) throw error;
  return data === true;
}

export async function selectCompanyPlan(companyId: string, planCode: PlanCode) {
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase no está configurado.');
  const tenant = await import('./tenant').then(m => m.getActiveTenant());
  if (tenant.companyId !== companyId) throw new Error('No puedes cambiar el plan de una empresa distinta a la empresa activa.');
  const { data: plan, error: planError } = await supabase.from('plans').select('id,code').eq('code',planCode).maybeSingle();
  if (planError || !plan) throw planError || new Error('Plan no encontrado.');
  const { data, error } = await supabase.rpc('select_company_plan', { p_company_id: companyId, p_plan_id: plan.id });
  if (error) throw error;
  return data;
}



export async function requestSaaSPasswordReset(email: string) {
  const supabase = getSupabase();
  if (!supabase) throw new Error("Supabase no está configurado.");
  return supabase.auth.resetPasswordForEmail(email.trim().toLowerCase(), {
    redirectTo: getPalmyraAuthUrl("/auth?recovery=1")
  });
}

export async function updateSaaSPassword(password: string) {
  const supabase = getSupabase();
  if (!supabase) throw new Error("Supabase no está configurado.");
  return supabase.auth.updateUser({ password });
}
