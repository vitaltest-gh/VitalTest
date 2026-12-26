/**
 * Step 1.5b per-metric comparison thresholds and regime policies.
 *
 * These INITIAL values were chosen from the EPYC 7763 sensitivity study
 * (10 base vs 10 variant runs) and are NOT yet validated against the A/A
 * and A/B comparison workflows (`aa-test.yml`, `ab-test.yml`):
 * - +200 KB payload moved LCP +14.4% and transferred KB +19.4%
 *   (detected 100% at 10%, 0% at 20%; base false alarms 0%).
 * - +1 fixed-work task moved TBT +18.5%
 *   (detected 100% at 10%, 25% at 20%; base false alarms 0%).
 * - At 1% packet loss, LCP base-vs-base false alarms were 18.9% at 10%
 *   and 8.9% at 50%, while bytes/TBT/click base false alarms were 0%.
 * - TBT median differs across hosts (805, 1208, 1518 ms), so comparisons
 *   run base and head in the same job in ABBA order.
 */

export type LossRegime = "loss-free" | "low" | "resilience";
export type MetricTier = "verdict" | "cpu-gated" | "informational";
export type RegimePolicy =
  | "verdict"
  | "confirmRequired"
  | "noVerdict"
  | "informational";

export interface MetricRuleConfig {
  tier: MetricTier;
  unit: "ms" | "KB" | "MB" | "count";
  relThreshold: number;
  absFloor: number;
  regimes: Record<LossRegime, RegimePolicy>;
}

/** Extra ABBA pairs executed when confirm-on-flag triggers (initial value, unvalidated). */
export const COMPARE_CONFIRM_EXTRA_PAIRS = 3;

/** Hard cap on extra confirm-on-flag pairs per comparison (initial value, unvalidated). */
export const COMPARE_MAX_CONFIRM_EXTRA_PAIRS = 3;

/**
 * Two-sided Mann-Whitney U significance threshold required on combined passes
 * after a confirm round to emit a final REGRESSION / IMPROVEMENT verdict.
 * Initial value — unvalidated (replay also evaluates 0.01).
 */
export const COMPARE_SEPARATION_ALPHA = 0.05;

/** Upper packetLossPct boundary for "low" loss regime (> 1% is "resilience"). */
export const COMPARE_LOW_LOSS_MAX_PCT = 1;

/**
 * Default rule applied to `clickToPaintMs.*` scripted click-to-paint metrics.
 * Initial value: 20% relative, 10 ms absolute floor (0% base false alarms in study; unvalidated).
 */
export const CLICK_METRIC_RULE: MetricRuleConfig = {
  tier: "verdict",
  unit: "ms",
  relThreshold: 0.2,
  absFloor: 10,
  regimes: {
    "loss-free": "verdict",
    low: "verdict",
    resilience: "noVerdict",
  },
};

/**
 * Single authoritative per-metric rule table for `vitaltest compare`.
 * - "verdict":         can emit REGRESSION / IMPROVEMENT / UNCHANGED
 * - "confirmRequired": verdict-capable in low-loss ONLY via confirm-on-flag
 * - "noVerdict":       range shown, no verdict (e.g. >1% resilience regime)
 * - "informational":   always INFORMATIONAL (never emits a verdict)
 */
export const METRIC_RULES: Record<string, MetricRuleConfig> = {
  // Deterministic on the fixture; 0% base false alarms at 1% loss.
  // +200 KB moved bytes +19.4% (5% catches smaller ~50-100 KB regressions).
  totalTransferredKb: {
    tier: "verdict",
    unit: "KB",
    relThreshold: 0.05,
    absFloor: 5,
    regimes: {
      "loss-free": "verdict",
      low: "verdict",
      resilience: "noVerdict",
    },
  },
  // +200 KB moved LCP +14.4% (100% detected at 10%, 0% at 20%).
  // At 1% loss, base-vs-base false alarms were 18.9% at 10% -> confirmRequired.
  lcpMs: {
    tier: "verdict",
    unit: "ms",
    relThreshold: 0.1,
    absFloor: 50,
    regimes: {
      "loss-free": "verdict",
      low: "confirmRequired",
      resilience: "noVerdict",
    },
  },
  // Same timing regime as lcpMs; confirmRequired under low packet loss.
  fcpMs: {
    tier: "verdict",
    unit: "ms",
    relThreshold: 0.1,
    absFloor: 50,
    regimes: {
      "loss-free": "verdict",
      low: "confirmRequired",
      resilience: "noVerdict",
    },
  },
  // +1 fixed-work task moved TBT +18.5% (100% at 10%, 25% at 20%; 0% base FA).
  // Verdict ONLY when CPU throttle is verified on every counted pass.
  tbtMs: {
    tier: "cpu-gated",
    unit: "ms",
    relThreshold: 0.1,
    absFloor: 50,
    regimes: {
      "loss-free": "verdict",
      low: "verdict",
      resilience: "noVerdict",
    },
  },
  // Informational long-task context next to TBT (probe windows excluded; never emits a verdict).
  longTaskCount: {
    tier: "informational",
    unit: "count",
    relThreshold: 0,
    absFloor: 0,
    regimes: {
      "loss-free": "informational",
      low: "informational",
      resilience: "informational",
    },
  },
  longTaskTotalMs: {
    tier: "informational",
    unit: "ms",
    relThreshold: 0,
    absFloor: 0,
    regimes: {
      "loss-free": "informational",
      low: "informational",
      resilience: "informational",
    },
  },
  // Informational only; never emits a regression or improvement verdict.
  jsHeapPeakMb: {
    tier: "informational",
    unit: "MB",
    relThreshold: 0.2,
    absFloor: 0.5,
    regimes: {
      "loss-free": "informational",
      low: "informational",
      resilience: "informational",
    },
  },
};

export function getMetricRuleConfig(metric: string): MetricRuleConfig {
  if (METRIC_RULES[metric]) {
    return METRIC_RULES[metric]!;
  }
  if (metric.startsWith("clickToPaintMs.")) {
    return CLICK_METRIC_RULE;
  }
  return {
    tier: "informational",
    unit: "ms",
    relThreshold: 0.2,
    absFloor: 50,
    regimes: {
      "loss-free": "informational",
      low: "informational",
      resilience: "informational",
    },
  };
}
