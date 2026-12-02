import { useEffect, useState } from "react";
import { type PlanDiscountMap } from "../config/planPricing";
import {
  PLAN_DISCOUNTS_EVENT,
  getCachedPlanDiscounts,
  loadPlanDiscounts,
} from "../services/planDiscounts";

/** Descuentos por código de plan, con caché local y refresco en segundo plano. */
export function usePlanDiscounts(): PlanDiscountMap {
  const [discounts, setDiscounts] = useState<PlanDiscountMap>(() => getCachedPlanDiscounts());

  useEffect(() => {
    let active = true;
    const onChange = () => setDiscounts(getCachedPlanDiscounts());
    window.addEventListener(PLAN_DISCOUNTS_EVENT, onChange);
    window.addEventListener("storage", onChange);
    void loadPlanDiscounts()
      .then((map) => { if (active) setDiscounts(map); })
      .catch(() => {});
    return () => {
      active = false;
      window.removeEventListener(PLAN_DISCOUNTS_EVENT, onChange);
      window.removeEventListener("storage", onChange);
    };
  }, []);

  return discounts;
}
