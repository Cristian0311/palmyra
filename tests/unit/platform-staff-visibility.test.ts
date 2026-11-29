import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const MIGRATION = "20261128180000_platform_staff_visibility.sql";

function migrationSql(): string {
  return readFileSync(join(process.cwd(), "supabase/migrations", MIGRATION), "utf8");
}

test("La migración de visibilidad de personal define las dos RPCs nuevas", () => {
  const sql = migrationSql();
  for (const rpc of ["get_platform_company_employees", "get_platform_company_staff_activity"]) {
    assert.match(sql, new RegExp(`create or replace function public\\.${rpc}`), rpc);
    assert.match(sql, new RegExp(`revoke all on function public\\.${rpc}`), rpc);
    assert.match(sql, new RegExp(`grant execute on function public\\.${rpc}\\(uuid,integer,integer\\)|grant execute on function public\\.${rpc}\\(uuid,integer\\)`), rpc);
  }
});

test("Las RPCs de personal son security definer gated por platform_admins", () => {
  const sql = migrationSql();
  assert.equal((sql.match(/security definer/g) || []).length >= 6, true, "todas las funciones deben ser security definer");
  assert.match(sql, /perform private\.assert_platform_admin\(\)/);
  assert.match(sql, /not exists\(select 1 from public\.platform_admins/);
  assert.doesNotMatch(sql, /grant[\s\S]*?to\s+service_role/, "ningún grant a service_role");
});

test("La migración es aditiva y de solo lectura", () => {
  const sql = migrationSql();
  assert.doesNotMatch(sql, /drop\s+table/i);
  assert.doesNotMatch(sql, /insert\s+into/i);
  assert.doesNotMatch(sql, /\bupdate\s+(?!public\.device_access_invites\b)/i);
  assert.doesNotMatch(sql, /delete\s+from/i);
});

test("Los conteos y el feed de altas están presentes en la migración", () => {
  const sql = migrationSql();
  for (const key of ["employees_total", "employees_new_30d", "invitations_pending", "device_links_active", "staff_recent"]) {
    assert.match(sql, new RegExp(`'${key}'`), key);
  }
  for (const label of ["Alta de empleado: ", "Invitación enviada a ", "Invitación aceptada por ", "Enlace de acceso generado para ", "Enlace usado en el equipo ", "Equipo revocado: "]) {
    assert.match(sql, new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), label);
  }
  assert.match(sql, /from public\.device_access_invites/, "el feed incluye los enlaces de acceso");
  assert.match(sql, /from public\.license_leases/, "el console expone los leases");
});

test("El panel standalone consume las RPCs por nombre y nunca tablas de personal", () => {
  const api = readFileSync(join(process.cwd(), "admin/platformAdminApi.ts"), "utf8");
  assert.match(api, /rpc\("get_platform_company_employees"/);
  assert.match(api, /rpc\("get_platform_company_staff_activity"/);
  assert.match(api, /export async function loadPlatformCompanyEmployees/);
  assert.match(api, /export async function loadPlatformCompanyStaffActivity/);
  assert.match(api, /export type PlatformEmployee/);
  assert.match(api, /export type PlatformStaffEvent/);
});

test("admin/ no lee tablas de personal directamente (solo RPC)", () => {
  const files = ["admin/platformAdminApi.ts", "admin/views/CompaniesView.tsx", "admin/views/Overview.tsx", "admin/views/UsersView.tsx", "admin/supabase.ts"];
  for (const file of files) {
    const content = readFileSync(join(process.cwd(), file), "utf8");
    for (const table of ["employees", "company_invitations", "device_access_invites", "license_leases"]) {
      assert.doesNotMatch(content, new RegExp(`\\.from\\(\\s*["']${table}["']`), `${file} no debe consultar ${table} directamente`);
    }
  }
});

test("La app in-app replica los loaders y la UI muestra el personal", () => {
  const consoleService = readFileSync(join(process.cwd(), "src/services/platformAdminConsole.ts"), "utf8");
  assert.match(consoleService, /"get_platform_company_employees"/);
  assert.match(consoleService, /"get_platform_company_staff_activity"/);

  const companies = readFileSync(join(process.cwd(), "admin/views/CompaniesView.tsx"), "utf8");
  assert.match(companies, /"equipo"/, "pestaña Equipo");
  assert.match(companies, /EMPLEADOS OPERATIVOS/);
  assert.match(companies, /INVITACIONES/);
  assert.match(companies, /ENLACES DE ACCESO/);

  const overview = readFileSync(join(process.cwd(), "admin/views/Overview.tsx"), "utf8");
  assert.match(overview, /Altas de personal recientes/);
  assert.match(overview, /employees_new_30d/);

  const overviewPanel = readFileSync(join(process.cwd(), "src/components/platformAdmin/OverviewPanel.tsx"), "utf8");
  assert.match(overviewPanel, /Altas de personal recientes/);
  assert.match(overviewPanel, /staff_recent/);

  const companiesPanel = readFileSync(join(process.cwd(), "src/components/platformAdmin/CompaniesPanel.tsx"), "utf8");
  assert.match(companiesPanel, /loadPlatformCompanyEmployees/);
  assert.match(companiesPanel, /Actividad de personal/);
});

test("El LIMIT de los feeds de personal recorta dentro del subquery, no en el agregado", () => {
  const sql = readFileSync(join(process.cwd(), "supabase/migrations/20261128180000_platform_staff_visibility.sql"), "utf8")
    .split("\r\n").join("\n");
  const count = (needle: string) => sql.split(needle).length - 1;

  // Un `order by ... limit` hermano del jsonb_agg lanza 42803 al ejecutar la RPC.
  // CREATE FUNCTION acepta esa sintaxis, asi que la regresion comprueba la forma:
  // cada feed debe recortar dentro de su subquery y cerrar con alias.
  assert.equal(count("select x from ("), 3, "empleado, licencias y altas global anidan su recorte");
  assert.equal(count(") u" + "\n      order by (u.x->>'at') desc" + "\n      limit "), 2, "el recorte cierra el subquery interno con alias u");
  assert.equal(count(") ev),'[]'::jsonb)"), 2, "el feed termina con subquery aliasado y coalesce");
});
