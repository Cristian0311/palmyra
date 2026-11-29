import {
  ArrowLeftRight,
  BarChart,
  Bell,
  BookOpen,
  CircleDollarSign,
  ClipboardCheck,
  Contact,
  FileText,
  Headphones,
  Landmark,
  LayoutDashboard,
  Package,
  Settings,
  ShieldCheck,
  ShoppingCart,
  Sparkles,
  Truck,
  Users,
  type LucideIcon
} from "lucide-react";
import type { PlanFeature } from "../services/planAccess";
import { canManageSettings, NOTIFICATIONS_PATH } from "./settingsAccess";
import { hasUserPermission, type PermissionUser } from "./permissions";

export type NavItem = {
  name: string;
  href: string;
  icon: LucideIcon;
  permission?: string;
  public?: boolean;
  requiredFeature?: PlanFeature;
};

/**
 * Único inventario de secciones. `permission` es la clave canónica que devuelve
 * `public.permissions`; `public: true` significa "cualquier usuario autenticado",
 * y Configuración YA no lo es: sin `settings.manage` el empleado ve Notificaciones
 * (su centro de avisos vive dentro de esta ruta) en lugar del ajuste del negocio.
 */
export const ADMIN_NAV_ITEMS: NavItem[] = [
  { name: "Dashboard", href: "/", icon: LayoutDashboard, permission: "reports.view" },
  { name: "POS", href: "/pos", icon: ShoppingCart, permission: "pos.access" },
  { name: "Transferencias", href: "/transfers", icon: ArrowLeftRight, permission: "inventory.manage", requiredFeature: "transfers" as PlanFeature },
  { name: "Clientes", href: "/customers", icon: Contact, permission: "customers.manage", requiredFeature: "customers_suppliers" as PlanFeature },
  { name: "Cotizaciones", href: "/quotes", icon: FileText, permission: "pos.access" },
  { name: "Inventario", href: "/inventory", icon: Package, permission: "inventory.manage" },
  { name: "Auditoría", href: "/inventory-audit", icon: ClipboardCheck, permission: "inventory.manage", requiredFeature: "inventory_audit" as PlanFeature },
  { name: "Proveedores", href: "/suppliers", icon: Truck, permission: "suppliers.manage", requiredFeature: "customers_suppliers" as PlanFeature },
  { name: "Bancos", href: "/banks", icon: Landmark, permission: "settings.manage", requiredFeature: "banking" as PlanFeature },
  { name: "Garantías y devoluciones", href: "/returns", icon: ShieldCheck, permission: "pos.access", requiredFeature: "warranty_returns" as PlanFeature },
  { name: "Reportes", href: "/reports", icon: BarChart, permission: "reports.view" },
  { name: "Configuración", href: "/settings", icon: Settings, permission: "settings.manage" },
  { name: "Equipo", href: "/team", icon: Users, permission: "employees.manage" },
  { name: "Soporte", href: "/help-center", icon: Headphones, public: true },
  { name: "Plan", href: "/subscription", icon: Sparkles, permission: "settings.manage" },
  { name: "Tasa de cambio", href: "/exchange-rate", icon: CircleDollarSign, public: true },
  { name: "Tutorial", href: "/tutorial", icon: BookOpen, public: true },
];

const NOTIFICATIONS_NAV_ITEM: NavItem = { name: "Notificaciones", href: NOTIFICATIONS_PATH, icon: Bell, public: true };

export const CASHIER_NAV_ITEMS: NavItem[] = [
  { name: "POS", href: "/pos", icon: ShoppingCart },
  { name: "Cotizaciones", href: "/quotes", icon: FileText },
  { name: "Notificaciones", href: NOTIFICATIONS_PATH, icon: Bell, public: true },
  { name: "Soporte", href: "/help-center", icon: Headphones, public: true },
];

/**
 * Secciones que el usuario ve y puede abrir. El administrador ve todo; el empleado
 * ve lo que su rol concede (con las claves antiguas traducidas) más el POS, que es
 * su herramienta de trabajo, y sus propios avisos.
 */
export function visibleNavItems(user: PermissionUser): NavItem[] {
  const isAdmin = user?.role === "admin";
  const items: NavItem[] = [];
  for (const item of ADMIN_NAV_ITEMS) {
    if (item.href === "/settings") {
      if (isAdmin || canManageSettings(user)) items.push(item);
      else items.push(NOTIFICATIONS_NAV_ITEM);
      continue;
    }
    if (isAdmin || item.public || item.href === "/pos" || hasUserPermission(user, item.permission)) {
      items.push(item);
    }
  }
  return items.length > 0 ? items : CASHIER_NAV_ITEMS;
}

/** Primera sección distinta del POS a la que un empleado puede volver. */
export function employeeMenuHref(user: PermissionUser): string {
  const items = visibleNavItems(user).filter((item) => item.href !== "/pos");
  const preferred = items.find((item) => item.href === "/") || items.find((item) => item.permission === "pos.access") || items[0];
  return preferred?.href || "/help-center";
}
