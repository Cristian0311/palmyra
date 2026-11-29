/**
 * El dueño lo pidió el 28-nov-2026: un empleado debe ver y poder abrir las secciones
 * que su rol concede (antes quedaba encerrado en «APERTURA DE CAJA» porque el pull
 * local entregaba claves snake_case que ningún filtro reconocía) y NUNCA Configuración.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { hasUserPermission, isAdminUser, normalizePermissionKeys } from "../../src/utils/permissions";
import { ADMIN_NAV_ITEMS, CASHIER_NAV_ITEMS, employeeMenuHref, visibleNavItems } from "../../src/utils/navAccess";
import { NOTIFICATIONS_PATH } from "../../src/utils/settingsAccess";

const source = (path: string) => readFileSync(path, "utf8");

const namesFor = (user: { role?: string; permissions?: string[] }) =>
  visibleNavItems(user).map((item) => item.name);

test("an employee sees the sections their permissions grant", () => {
  const names = namesFor({ role: "employee", permissions: ["cash.close", "pos.access", "customers.manage"] });
  for (const expected of ["POS", "Cotizaciones", "Clientes", "Soporte"]) {
    assert.ok(names.includes(expected), `missing ${expected}: ${names.join(", ")}`);
  }
  assert.ok(!names.includes("Inventario"));
  assert.ok(!names.includes("Equipo"));
  assert.ok(!names.includes("Reportes"));
});

test("an employee never gets Configuración, only their notifications", () => {
  const items = visibleNavItems({ role: "employee", permissions: ["cash.close", "pos.access"] });
  assert.ok(!items.some((item) => item.href === "/settings"), "Configuración must not be offered to a plain employee");
  const notifications = items.find((item) => item.name === "Notificaciones");
  assert.equal(notifications?.href, NOTIFICATIONS_PATH);
  // El mismo empleado, con el permiso explícito, sí administra la empresa.
  assert.ok(namesFor({ role: "employee", permissions: ["settings.manage"] }).includes("Configuración"));
});

test("legacy snake_case permissions still open the same sections", () => {
  const canonical = visibleNavItems({ role: "employee", permissions: ["pos.access", "inventory.manage", "reports.view", "employees.manage"] }).map(i => i.href);
  const legacy = visibleNavItems({ role: "employee", permissions: ["pos_access", "inventory_access", "reports_access", "employees.manage"] }).map(i => i.href);
  assert.deepEqual(legacy, canonical);
  assert.deepEqual(normalizePermissionKeys(["pos_access", "admin_access", "cash_audit"]), ["pos.access", "settings.manage", "cash.close"]);
  assert.equal(hasUserPermission({ role: "employee", permissions: ["inventory.transfer"] }, "inventory.manage"), true);
});

test("the shift-open panel cannot trap an employee", () => {
  const startup = source("src/pages/POSStartupScreen.tsx");
  const escapes = [...startup.matchAll(/navigate\(employeeMenuHref\(currentUser\)\)/g)].length;
  const employeeExits = [...startup.matchAll(/onClick=\{\(\) => logout\(\)\}/g)].length;
  // Cada rama de empleado del modal (resumen, formulario y sin sucursal) necesita
  // la salida a sus secciones; si se añade una salida nueva sin ella, atrapa.
  assert.equal(escapes, employeeExits, "every employee branch of the shift modal must offer a way back to its sections");
  assert.ok(escapes >= 3, "the shift summary, the open form and the no-branch state all need the escape");
  assert.match(startup, /logout\(\)/);
  assert.equal(employeeMenuHref({ role: "employee", permissions: ["pos.access"] }), "/quotes");
  assert.equal(employeeMenuHref({ role: "employee", permissions: ["reports.view", "pos.access"] }), "/");
  assert.ok(employeeMenuHref({ role: "employee", permissions: [] }).length > 1);
});

test("the admin keeps the whole inventory and the route guards share one vocabulary", () => {
  assert.equal(visibleNavItems({ role: "admin", permissions: [] }).length, ADMIN_NAV_ITEMS.length);
  assert.ok(ADMIN_NAV_ITEMS.length > CASHIER_NAV_ITEMS.length);
  assert.equal(isAdminUser({ role: "admin", permissions: [] }), true);
  const app = source("src/App.tsx");
  assert.match(app, /const can = \(permission: string\) => hasUserPermission\(currentUser, permission\)/);
  // Un solo inventario de secciones: el sidebar no puede volver a duplicarlo.
  const layout = source("src/components/Layout.tsx");
  assert.match(layout, /visibleNavItems as resolveNavItems/);
  assert.doesNotMatch(layout, /href:\s*["']\/settings["']/);
  assert.doesNotMatch(layout, /name:\s*["']Equipo["']/);
  const settingsAccess = source("src/utils/settingsAccess.ts");
  assert.match(settingsAccess, /hasUserPermission\(user, 'settings\.manage'\)/);
});
