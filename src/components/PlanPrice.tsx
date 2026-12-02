import { applyPlanDiscount, formatUsdAmount, planDiscountBadge } from "../config/planPricing";

type PlanPriceSize = "xs" | "sm" | "md" | "lg" | "xl";

const FINAL_SIZE: Record<PlanPriceSize, string> = {
  xs: "text-sm",
  sm: "text-base",
  md: "text-lg",
  lg: "text-2xl",
  xl: "text-3xl",
};

const ORIGINAL_SIZE: Record<PlanPriceSize, string> = {
  xs: "text-[10px]",
  sm: "text-[11px]",
  md: "text-xs",
  lg: "text-sm",
  xl: "text-base",
};

const BADGE_SIZE: Record<PlanPriceSize, string> = {
  xs: "text-[8px] px-1 py-0",
  sm: "text-[9px] px-1 py-0",
  md: "text-[10px] px-1.5 py-0.5",
  lg: "text-[11px] px-2 py-0.5",
  xl: "text-xs px-2 py-0.5",
};

const SUFFIX_SIZE: Record<PlanPriceSize, string> = {
  xs: "text-[9px]",
  sm: "text-[10px]",
  md: "text-[11px]",
  lg: "text-xs",
  xl: "text-sm",
};

export default function PlanPrice({
  basePrice,
  percent = 0,
  suffix = "",
  size = "md",
  tone = "default",
  className = "",
  freeLabel = "Gratis",
}: {
  basePrice: number;
  percent?: number;
  suffix?: string;
  size?: PlanPriceSize;
  tone?: "default" | "inverse";
  className?: string;
  freeLabel?: string;
}) {
  const base = Number(basePrice) || 0;
  if (base <= 0) {
    return (
      <span className={`font-black ${FINAL_SIZE[size]} ${tone === "inverse" ? "text-white" : "text-[#3B1B78]"} ${className}`}>
        {freeLabel}
      </span>
    );
  }

  const finalPrice = applyPlanDiscount(base, percent);
  const badge = planDiscountBadge(percent);
  const originalTone = tone === "inverse" ? "text-white/60" : "text-slate-400";
  const finalTone = tone === "inverse" ? "text-white" : "text-[#3B1B78]";
  const suffixTone = tone === "inverse" ? "text-white/70" : "text-slate-500";

  if (!badge) {
    return (
      <span className={`whitespace-nowrap ${className}`}>
        <span className={`font-black ${FINAL_SIZE[size]} ${finalTone}`}>{formatUsdAmount(finalPrice)}</span>
        {suffix ? <span className={`font-bold ${SUFFIX_SIZE[size]} ${suffixTone}`}>{suffix}</span> : null}
      </span>
    );
  }

  const percentNumber = Math.round((percent ?? 0) * 100) / 100;
  return (
    <span className={`inline-flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 ${className}`}>
      <span className={`grow-0 whitespace-nowrap font-bold line-through decoration-2 ${ORIGINAL_SIZE[size]} ${originalTone}`}>
        {formatUsdAmount(base)}
      </span>
      <span className={`whitespace-nowrap font-black ${FINAL_SIZE[size]} ${finalTone}`}>{formatUsdAmount(finalPrice)}</span>
      {suffix ? <span className={`whitespace-nowrap font-bold ${SUFFIX_SIZE[size]} ${suffixTone}`}>{suffix}</span> : null}
      <span
        className={`inline-flex shrink-0 items-center rounded-full bg-emerald-100 font-black uppercase tracking-wide text-emerald-700 ${BADGE_SIZE[size]}`}
        title={`${percentNumber}% de descuento sobre el precio normal`}
      >
        {badge}
      </span>
    </span>
  );
}
