/**
 * Vocabulario único de permisos del cliente.
 *
 * El servidor canónica las claves (`private.normalize_permission_key`), pero el
 * cliente tiene rutas locales —el pull de sync, el registro local y cachés de
 * versiones anteriores— que siguen guardando claves antiguas en snake_case. Esas
 * claves nunca coinciden con las que consultan el sidebar y las rutas, así que un
 * empleado restored por esa vía perdía TODAS sus secciones y quedaba encerrado en
 * el POS. Aquí se traduce una sola vez, al leer.
 */
const PERMISSION_ALIASES: Record<string, string> = {
  'pos.use': 'pos.access',
  'pos_access': 'pos.access',
  'reports_access': 'reports.view',
  'audit.view': 'reports.view',
  'inventory_access': 'inventory.manage',
  'inventory.adjust': 'inventory.manage',
  'inventory.transfer': 'inventory.manage',
  'cash_audit': 'cash.close',
  'admin_access': 'settings.manage',
  'settings_access': 'settings.manage',
};

export type PermissionUser = { role?: string; permissions?: string[] } | null | undefined;

export function normalizePermissionKeys(permissions?: string[] | null): string[] {
  if (!Array.isArray(permissions)) return [];
  const keys = new Set<string>();
  for (const raw of permissions) {
    const key = String(raw || '').trim();
    if (!key) continue;
    keys.add(PERMISSION_ALIASES[key] || key);
  }
  return Array.from(keys);
}

export function hasUserPermission(user: PermissionUser, permission?: string): boolean {
  if (!permission) return false;
  if (user?.role === 'admin') return true;
  return normalizePermissionKeys(user?.permissions).includes(permission);
}

export function isAdminUser(user: PermissionUser): boolean {
  return user?.role === 'admin';
}
