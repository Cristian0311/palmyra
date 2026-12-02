import { getSupabase } from "../lib/supabase";
import { clampDiscountPercent, type PlanDiscountMap } from "../config/planPricing";

const CACHE_KEY = "palmyra:plan-discounts:v1";
const CACHE_TTL_MS = 10 * 60_000;
export const PLAN_DISCOUNTS_EVENT = "palmyra:plan-discounts-changed";

type CacheShape = { savedAt: number; map: PlanDiscountMap };

let memoryCache: CacheShape | null = null;

function sanitizeMap(input: unknown): PlanDiscountMap {
  const map: PlanDiscountMap = {};
  if (Array.isArray(input)) {
    for (const row of input) {
      const record = row as { code?: unknown; discount_percent?: unknown } | null;
      const code = String(record?.code || "").trim();
      if (!code) continue;
      map[code] = clampDiscountPercent(record?.discount_percent);
    }
    return map;
  }
  if (input && typeof input === "object") {
    for (const [code, value] of Object.entries(input as Record<string, unknown>)) {
      map[code] = clampDiscountPercent(value);
    }
  }
  return map;
}

function readStoredCache(): CacheShape | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CacheShape | null;
    if (!parsed || typeof parsed.savedAt !== "number" || !parsed.map) return null;
    return { savedAt: parsed.savedAt, map: sanitizeMap(parsed.map) };
  } catch {
    return null;
  }
}

function writeStoredCache(shape: CacheShape): void {
  memoryCache = shape;
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(shape)); } catch {}
  try { window.dispatchEvent(new Event(PLAN_DISCOUNTS_EVENT)); } catch {}
}

/**
 * Último mapa conocido de descuentos (aunque esté vencido). Permite pintar
 * precios correctos sin conexión: se conserva lo último leído del servidor.
 */
export function getCachedPlanDiscounts(): PlanDiscountMap {
  if (!memoryCache) memoryCache = readStoredCache();
  return { ...(memoryCache?.map || {}) };
}

/**
 * Lee los descuentos vigentes del servidor. Si la función aún no existe en la
 * base (migración pendiente) o no hay red, devuelve la caché anterior.
 */
export async function loadPlanDiscounts(force = false): Promise<PlanDiscountMap> {
  if (!memoryCache) memoryCache = readStoredCache();
  if (!force && memoryCache && Date.now() - memoryCache.savedAt < CACHE_TTL_MS) {
    return { ...memoryCache.map };
  }
  const supabase = getSupabase();
  if (!supabase) return getCachedPlanDiscounts();
  try {
    const { data, error } = await supabase.rpc("get_plan_discounts");
    if (error) throw error;
    const map = sanitizeMap(data);
    writeStoredCache({ savedAt: Date.now(), map });
    return { ...map };
  } catch {
    return getCachedPlanDiscounts();
  }
}

/** Fija (o quita, con 0) el descuento de un plan. Solo platform_admins. */
export async function setPlanDiscount(code: string, percent: number): Promise<PlanDiscountMap> {
  const supabase = getSupabase();
  if (!supabase) throw new Error("Supabase no está configurado.");
  const normalized = clampDiscountPercent(percent);
  const { error } = await supabase.rpc("set_platform_plan_discount", {
    p_code: code,
    p_percent: normalized,
  });
  if (error) throw error;
  return loadPlanDiscounts(true);
}
