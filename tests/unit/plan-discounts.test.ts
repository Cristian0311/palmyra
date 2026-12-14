import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_PLAN_DISCOUNT_PERCENT,
  applyPlanDiscount,
  clampDiscountPercent,
  discountPercentFor,
  formatUsdAmount,
  planDiscountBadge,
} from "../../src/config/planPricing";

// El checkout de Windows escribe CRLF (core.autocrlf=true, sin .gitattributes) y
// este archivo compara literales de varias líneas: sin normalizar, el literal
// "\n" nunca encuentra al "catch {" aunque el código sea idéntico.
const source = (path: string) =>
  readFileSync(join(process.cwd(), path), "utf8").replace(/\r\n?/g, "\n");

test("clampDiscountPercent accepts only whole percentages from 0 to 90", () => {
  assert.equal(clampDiscountPercent(50), 50);
  assert.equal(clampDiscountPercent("35"), 35);
  assert.equal(clampDiscountPercent(-10), 0);
  assert.equal(clampDiscountPercent(150), MAX_PLAN_DISCOUNT_PERCENT);
  assert.equal(clampDiscountPercent("abc"), 0);
  assert.equal(clampDiscountPercent(null), 0);
  assert.equal(clampDiscountPercent(49.6), 50);
});

test("applyPlanDiscount keeps cents and never goes negative", () => {
  assert.equal(applyPlanDiscount(25, 50), 12.5);
  assert.equal(applyPlanDiscount(15, 33), 10.05);
  assert.equal(applyPlanDiscount(10, 0), 10);
  assert.equal(applyPlanDiscount(0, 50), 0);
  assert.equal(applyPlanDiscount(-5, 50), 0);
  assert.equal(applyPlanDiscount(10, 100), 1);
});

test("formatUsdAmount prints integers without decimals and cents with two", () => {
  assert.equal(formatUsdAmount(10), "$10");
  assert.equal(formatUsdAmount(7.5), "$7.50");
  assert.equal(formatUsdAmount(0), "$0");
});

test("planDiscountBadge and discountPercentFor read plan codes safely", () => {
  assert.equal(planDiscountBadge(50), "-50%");
  assert.equal(planDiscountBadge(0), null);
  assert.equal(discountPercentFor({ growth: 25 }, "growth"), 25);
  assert.equal(discountPercentFor({ growth: 25 }, "pro"), 0);
  assert.equal(discountPercentFor(null, "pro"), 0);
});

test("PlanPrice shows the struck original price, the final price and the badge", () => {
  const price = source("src/components/PlanPrice.tsx");
  assert.ok(price.includes("applyPlanDiscount"));
  assert.ok(price.includes("line-through"));
  assert.ok(price.includes("planDiscountBadge"));
  assert.ok(price.includes("formatUsdAmount(base)"));
  assert.ok(price.includes("formatUsdAmount(finalPrice)"));
  assert.ok(price.includes("bg-emerald-100"));
});

test("plan discount service caches last known values and tolerates a missing RPC", () => {
  const service = source("src/services/planDiscounts.ts");
  assert.ok(service.includes('rpc("get_plan_discounts")'));
  assert.ok(service.includes("palmyra:plan-discounts:v1"));
  assert.ok(service.includes("catch {\n    return getCachedPlanDiscounts();"));
  assert.ok(service.includes('rpc("set_platform_plan_discount"'));
  const hook = source("src/hooks/usePlanDiscounts.ts");
  assert.ok(hook.includes("loadPlanDiscounts()"));
  assert.ok(hook.includes("PLAN_DISCOUNTS_EVENT"));
});

test("the migration persists discounts and applies them to server quotes", () => {
  const sql = source("supabase/migrations/20261201120000_plan_discounts.sql");
  assert.ok(sql.includes("function private.plan_discount_percent"));
  assert.ok(sql.includes("function private.plan_effective_price"));
  assert.ok(sql.includes("function public.get_plan_discounts()"));
  assert.ok(sql.includes("grant execute on function public.get_plan_discounts() to anon,authenticated;"));
  assert.ok(sql.includes("function public.set_platform_plan_discount(text,integer)"));
  assert.ok(sql.includes("v_quote:=round(private.plan_effective_price(v_plan.monthly_price,v_plan.features)*p_months,2);"));
  assert.ok(sql.includes("'discount_percent',private.plan_discount_percent(p.features)"));
  assert.ok(sql.includes("'mrr_usd'"));
});

test("signing out keeps the offline verifier unless access is revoked", () => {
  const saas = source("src/services/saas.ts");
  assert.ok(saas.includes("forgetOfflineAccess?: boolean"));
  assert.match(saas, /if \(forgetOfflineAccess\) \{\s*for \(const userId of userIds\) \{\s*clearCachedSaaSContext\(userId\);\s*forgetOfflineSaaSCredential\(userId\);/);
  assert.match(saas, /if \(forgetOfflineAccess\) \{\s*clearCachedSaaSContext\(\);\s*if \(scopeUserId\) forgetOfflineSaaSCredential\(scopeUserId\);/);
  assert.equal(saas.match(/forgetOfflineSaaSCredential\(/g)?.length, 2, "el verificador offline solo se borra cuando el acceso fue revocado");
  const app = source("src/App.tsx");
  assert.ok(app.includes("signOutSaaSAccount({ forgetOfflineAccess: true })"));
  const security = source("src/pages/Security.tsx");
  assert.ok(security.includes("signOutSaaSAccount({ forgetOfflineAccess: true })"));
});

test("logout copy no longer claims offline access is blocked", () => {
  const layout = source("src/components/Layout.tsx");
  assert.ok(!layout.includes("cierra sesión bloquea el acceso offline"));
  assert.ok(layout.includes("podrás volver a entrar sin conexión con tu correo y contraseña"));
});

test("every surface that shows a plan price renders the shared PlanPrice", () => {
  for (const path of [
    "src/pages/LandingPage.tsx",
    "src/pages/SaaSAuth.tsx",
    "src/pages/SaaSOnboarding.tsx",
    "src/pages/Subscription.tsx",
    "src/components/PlanFeatureGate.tsx",
    "src/components/platformAdmin/PaymentsPanel.tsx",
  ]) {
    const file = source(path);
    assert.ok(file.includes("<PlanPrice"), `${path} debe usar <PlanPrice>`);
    assert.ok(file.includes("discountPercentFor"), `${path} debe leer el descuento del plan`);
    assert.ok(!/US\$\{?\w+\.price\}?\/mes/.test(file), `${path} no debe imprimir el precio sin descuento`);
  }
  const landing = source("src/pages/LandingPage.tsx");
  assert.ok(landing.includes("priceUsd"));
});

test("the admin catalog lets platform admins set a 0-90% discount per plan", () => {
  const panel = source("src/components/platformAdmin/PaymentsPanel.tsx");
  assert.ok(panel.includes("setPlanDiscount(plan.code, next)"));
  assert.ok(panel.includes("clampDiscountPercent"));
  assert.ok(panel.includes('type="number" min="0" max="90"'));
  assert.ok(panel.includes("Descuento quitado"));
  const console = source("src/services/platformAdminConsole.ts");
  assert.ok(console.includes("discount_percent?: number | null"));
  assert.ok(console.includes("effective_price?: number | null"));
  const companies = source("src/components/platformAdmin/CompaniesPanel.tsx");
  assert.ok(companies.includes("item.effective_price ?? item.monthly_price"));
});
