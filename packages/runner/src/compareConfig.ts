/**
 * Step 1.5 paired comparison thresholds and metric tier configuration.
 *
 * ALL numeric thresholds and floors in this file are INITIAL GUESSES
 * to be tuned from the sensitivity study and A/A + A/B validation workflows.
 */

/** Initial guess: minimum relative delta (|head - base| / base) required for a verdict. */
export const COMPARE_RELATIVE_THRESHOLD = 0.2;

/** Initial guess: absolute floor (ms) for page-level time metrics (lcpMs, fcpMs, tbtMs). */
export const COMPARE_TIME_FLOOR_MS = 50;

/** Initial guess: absolute floor (ms) for scripted click-to-paint metrics. */
export const COMPARE_CLICK_FLOOR_MS = 15;

/** Initial guess: absolute floor (KB) for total transferred bytes. */
export const COMPARE_TRANSFER_FLOOR_KB = 5;

/** Initial guess: absolute floor (MB) for JS heap peak (informational only). */
export const COMPARE_HEAP_FLOOR_MB = 0.5;

/** Initial guess: extra ABBA pairs executed when confirm-on-flag triggers. */
export const COMPARE_CONFIRM_EXTRA_PAIRS = 3;

/** Hard cap on extra confirm-on-flag pairs per comparison (initial guess). */
export const COMPARE_MAX_CONFIRM_EXTRA_PAIRS = 3;

/** Initial guess: upper packetLossPct boundary for "low" loss regime (> 1% is "resilience"). */
export const COMPARE_LOW_LOSS_MAX_PCT = 1;

export type MetricTier = "verdict" | "cpu-gated" | "informational";

export interface MetricTierConfig {
  tier: MetricTier;
  unit: "ms" | "KB" | "MB";
  floor: number;
}

/**
 * Single authoritative metric-tier configuration for `vitaltest compare`.
 * - "verdict":       can emit REGRESSION / IMPROVEMENT / UNCHANGED
 * - "cpu-gated":     can emit verdicts ONLY when CPU throttle is verified on every counted pass
 * - "informational": never emits a verdict (always INFORMATIONAL)
 */
export const METRIC_TIERS: Record<string, MetricTierConfig> = {
  lcpMs: { tier: "verdict", unit: "ms", floor: COMPARE_TIME_FLOOR_MS },
  fcpMs: { tier: "verdict", unit: "ms", floor: COMPARE_TIME_FLOOR_MS },
  tbtMs: { tier: "cpu-gated", unit: "ms", floor: COMPARE_TIME_FLOOR_MS },
  totalTransferredKb: {
    tier: "verdict",
    unit: "KB",
    floor: COMPARE_TRANSFER_FLOOR_KB,
  },
  jsHeapPeakMb: {
    tier: "informational",
    unit: "MB",
    floor: COMPARE_HEAP_FLOOR_MB,
  },
};

export function getMetricTierConfig(metric: string): MetricTierConfig {
  if (METRIC_TIERS[metric]) {
    return METRIC_TIERS[metric]!;
  }
  if (metric.startsWith("clickToPaintMs.")) {
    return { tier: "verdict", unit: "ms", floor: COMPARE_CLICK_FLOOR_MS };
  }
  return { tier: "informational", unit: "ms", floor: COMPARE_TIME_FLOOR_MS };
}
