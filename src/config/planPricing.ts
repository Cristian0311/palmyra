export const MAX_PLAN_DISCOUNT_PERCENT = 90;

export type PlanDiscountMap = Record<string, number>;

export function clampDiscountPercent(value: unknown): number {
  const parsed = typeof value === "number"
    ? value
    : Number.parseInt(String(value ?? "").trim(), 10);
  if (!Number.isFinite(parsed)) return 0;
  return Math.min(MAX_PLAN_DISCOUNT_PERCENT, Math.max(0, Math.round(parsed)));
}

export function discountPercentFor(discounts: PlanDiscountMap | null | undefined, code: string): number {
  if (!discounts || !code) return 0;
  return clampDiscountPercent(discounts[code]);
}

/** Precio final con descuento, redondeado a centavos. */
export function applyPlanDiscount(basePrice: number, percent: number): number {
  const base = Number(basePrice);
  if (!Number.isFinite(base) || base <= 0) return 0;
  const pct = clampDiscountPercent(percent);
  if (pct === 0) return base;
  return Math.round(base * (100 - pct)) / 100;
}

export function formatUsdAmount(value: number): string {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return "$0";
  const rounded = Math.round(amount * 100) / 100;
  const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
  return `$${text}`;
}

export function planDiscountBadge(percent: number): string | null {
  const pct = clampDiscountPercent(percent);
  return pct > 0 ? `-${pct}%` : null;
}
