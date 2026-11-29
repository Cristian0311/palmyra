// Secciones reales de Configuración. Los slugs retirados (lan, connectivity,
// advanced, piloto, «Salud local») ya no forman parte del contrato: cualquier
// enlace viejo cae en «Empresa» (o en «Notificaciones» sin permisos) en lugar
// de dejar una pestaña fantasma.
import { hasUserPermission, type PermissionUser } from './permissions';

export const SETTINGS_SECTIONS = ['company', 'branches', 'categories', 'currency', 'ticket', 'visual', 'notifications'] as const;
export type SettingsSection = typeof SETTINGS_SECTIONS[number];
export const NOTIFICATIONS_PATH = '/settings?section=notifications';

export function canManageSettings(user: PermissionUser): boolean {
  return hasUserPermission(user, 'settings.manage');
}
export function canAccessSettingsSection(user: PermissionUser, section: string | null): boolean {
  return Boolean(user) && (canManageSettings(user) || section === 'notifications');
}
export function resolveSettingsSection(user: PermissionUser, section: string | null): SettingsSection {
  if (!canManageSettings(user)) return 'notifications';
  return SETTINGS_SECTIONS.includes(section as SettingsSection) ? section as SettingsSection : 'company';
}
