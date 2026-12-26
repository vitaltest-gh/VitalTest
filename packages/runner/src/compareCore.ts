import {
  COMPARE_CONFIRM_EXTRA_PAIRS,
  COMPARE_LOW_LOSS_MAX_PCT,
  COMPARE_RELATIVE_THRESHOLD,
  getMetricTierConfig,
  type MetricTier,
} from "./compareConfig.js";
import type {
  CompareMetricResult,
  CompareResult,
  LossRegime,
  MetricVerdict,
  OverallVerdict,
} from "./compare.schema.js";
import { escapeCell, fmtNum } from "./summarizeResults.js";

export type CompareSide = "base" | "head";

export function getLossRegime(packetLossPct: number): LossRegime {
  if (packetLossPct <= 0) return "loss-free";
  if (packetLossPct <= COMPARE_LOW_LOSS_MAX_PCT) return "low";
  return "resilience";
}

/**
 * Generates an ABBA alternating schedule of `pairs` pairs starting at `startPairIndex`:
 * pair 0 (odd 1st):  base, head
 * pair 1 (even 2nd): head, base
 * pair 2 (odd 3rd):  base, head
 * ...
 */
export function buildAbbaSchedule(
  pairs: number,
  startPairIndex: number = 0
): CompareSide[] {
  const schedule: CompareSide[] = [];
  for (let i = 0; i < pairs; i += 1) {
    const pairIdx = startPairIndex + i;
    if (pairIdx % 2 === 0) {
      schedule.push("base", "head");
    } else {
      schedule.push("head", "base");
    }
  }
  return schedule;
}

export function computeMedian(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export interface EvaluateMetricVerdictInput {
  metric: string;
  tier: MetricTier;
  floor: number;
  relativeThreshold?: number;
  lossRegime: LossRegime;
  baseMedian: number | null;
  headMedian: number | null;
  baseInsufficient: boolean;
  headInsufficient: boolean;
  allCpuThrottleVerified: boolean;
}

/**
 * Pure per-metric verdict rule (higher is worse for all v1 VitalTest metrics).
 * - Informational metrics always return INFORMATIONAL.
 * - Resilience-only loss regime (> 1% packet loss) always returns NO_VERDICT.
 * - Missing medians or insufficient valid passes on either side return INCONCLUSIVE.
 * - cpu-gated metrics (tbtMs) return NO_VERDICT unless CPU throttle was verified
 *   on EVERY counted pass.
 * - Zero baseline: 0 -> 0 is UNCHANGED; 0 -> >floor is REGRESSION (relative delta = +inf);
 *   0 -> <=floor is UNCHANGED.
 * - Otherwise REGRESSION if (head - base) > floor AND (head - base) / base > relativeThreshold;
 *   IMPROVEMENT symmetrically; else UNCHANGED.
 */
export function evaluateMetricVerdict(input: EvaluateMetricVerdictInput): {
  verdict: MetricVerdict;
  deltaAbs: number | null;
  deltaPct: number | null;
  reason: string | null;
} {
  const relThreshold = input.relativeThreshold ?? COMPARE_RELATIVE_THRESHOLD;
  const deltaAbs =
    input.baseMedian !== null && input.headMedian !== null
      ? Number((input.headMedian - input.baseMedian).toFixed(4))
      : null;
  const deltaPct =
    input.baseMedian !== null &&
    input.headMedian !== null &&
    input.baseMedian !== 0
      ? Number(
          (((input.headMedian - input.baseMedian) / input.baseMedian) * 100).toFixed(
            2
          )
        )
      : null;

  if (input.tier === "informational") {
    return {
      verdict: "INFORMATIONAL",
      deltaAbs,
      deltaPct,
      reason: "Informational metric only (never emits a verdict).",
    };
  }

  if (input.lossRegime === "resilience") {
    return {
      verdict: "NO_VERDICT",
      deltaAbs,
      deltaPct,
      reason: "Resilience-only loss regime (packetLossPct > 1%): range shown, no verdict.",
    };
  }

  if (input.baseInsufficient || input.headInsufficient) {
    return {
      verdict: "INCONCLUSIVE",
      deltaAbs,
      deltaPct,
      reason: "One or both sides had too few valid passes.",
    };
  }

  if (input.baseMedian === null || input.headMedian === null) {
    return {
      verdict: "INCONCLUSIVE",
      deltaAbs: null,
      deltaPct: null,
      reason: "Missing median on base or head side.",
    };
  }

  if (input.tier === "cpu-gated" && !input.allCpuThrottleVerified) {
    return {
      verdict: "NO_VERDICT",
      deltaAbs,
      deltaPct,
      reason: "CPU throttle was not verified on every counted pass; tbtMs verdict suppressed.",
    };
  }

  const diff = input.headMedian - input.baseMedian;
  if (input.baseMedian === 0) {
    if (diff > input.floor) {
      return {
        verdict: "REGRESSION",
        deltaAbs,
        deltaPct: null,
        reason: `Zero baseline increased by ${diff.toFixed(1)} (> floor ${input.floor}).`,
      };
    }
    return {
      verdict: "UNCHANGED",
      deltaAbs,
      deltaPct: input.headMedian === 0 ? 0 : null,
      reason:
        input.headMedian === 0
          ? null
          : `Zero baseline increased by ${diff.toFixed(1)} (<= floor ${input.floor}).`,
    };
  }

  const relDiff = diff / Math.abs(input.baseMedian);
  if (diff > input.floor && relDiff > relThreshold) {
    return {
      verdict: "REGRESSION",
      deltaAbs,
      deltaPct,
      reason: null,
    };
  }
  if (diff < -input.floor && -relDiff > relThreshold) {
    return {
      verdict: "IMPROVEMENT",
      deltaAbs,
      deltaPct,
      reason: null,
    };
  }
  return {
    verdict: "UNCHANGED",
    deltaAbs,
    deltaPct,
    reason: null,
  };
}

/**
 * Resolves a metric's final verdict after confirm-on-flag extra pairs.
 * A first-round REGRESSION or IMPROVEMENT persists only if the combined decision
 * matches it; otherwise it becomes "UNCONFIRMED (noise)".
 */
export function resolveConfirmedVerdict(
  firstRound: MetricVerdict,
  combinedRound: MetricVerdict
): MetricVerdict {
  if (firstRound === "REGRESSION" || firstRound === "IMPROVEMENT") {
    if (combinedRound === "INCONCLUSIVE") {
      return "INCONCLUSIVE";
    }
    return combinedRound === firstRound ? firstRound : "UNCONFIRMED (noise)";
  }
  return firstRound;
}

export function isActionableVerdict(verdict: MetricVerdict): boolean {
  return verdict === "REGRESSION" || verdict === "IMPROVEMENT";
}

export function computeOverallVerdict(params: {
  lossRegime: LossRegime;
  baseInsufficient: boolean;
  headInsufficient: boolean;
  metrics: ReadonlyArray<{ finalVerdict: MetricVerdict }>;
}): OverallVerdict {
  if (params.baseInsufficient || params.headInsufficient) {
    return "INCONCLUSIVE";
  }
  if (params.lossRegime === "resilience") {
    return "RESILIENCE_ONLY";
  }
  if (params.metrics.some((m) => m.finalVerdict === "INCONCLUSIVE")) {
    return "INCONCLUSIVE";
  }
  if (params.metrics.some((m) => m.finalVerdict === "REGRESSION")) {
    return "REGRESSION";
  }
  if (params.metrics.some((m) => m.finalVerdict === "UNCONFIRMED (noise)")) {
    return "UNCONFIRMED (noise)";
  }
  if (params.metrics.some((m) => m.finalVerdict === "IMPROVEMENT")) {
    return "IMPROVEMENT";
  }
  return "UNCHANGED";
}

export function summarizeSpread(values: readonly (number | null)[]) {
  const valid = values.filter((v): v is number => v !== null && Number.isFinite(v));
  return {
    min: valid.length === 0 ? null : Math.min(...valid),
    median: computeMedian(valid),
    max: valid.length === 0 ? null : Math.max(...valid),
    values: [...values],
  };
}

export function buildCompareMetricRow(params: {
  metric: string;
  baseValues: readonly (number | null)[];
  headValues: readonly (number | null)[];
  lossRegime: LossRegime;
  baseInsufficient: boolean;
  headInsufficient: boolean;
  allCpuThrottleVerified: boolean;
  relativeThreshold?: number;
  combinedBaseValues?: readonly (number | null)[];
  combinedHeadValues?: readonly (number | null)[];
  combinedAllCpuThrottleVerified?: boolean;
  combinedBaseInsufficient?: boolean;
  combinedHeadInsufficient?: boolean;
}): CompareMetricResult {
  const cfg = getMetricTierConfig(params.metric);
  const relThreshold = params.relativeThreshold ?? COMPARE_RELATIVE_THRESHOLD;

  const firstBaseSpread = summarizeSpread(params.baseValues);
  const firstHeadSpread = summarizeSpread(params.headValues);
  const firstEval = evaluateMetricVerdict({
    metric: params.metric,
    tier: cfg.tier,
    floor: cfg.floor,
    relativeThreshold: relThreshold,
    lossRegime: params.lossRegime,
    baseMedian: firstBaseSpread.median,
    headMedian: firstHeadSpread.median,
    baseInsufficient: params.baseInsufficient,
    headInsufficient: params.headInsufficient,
    allCpuThrottleVerified: params.allCpuThrottleVerified,
  });

  if (
    params.combinedBaseValues === undefined ||
    params.combinedHeadValues === undefined
  ) {
    return {
      metric: params.metric,
      unit: cfg.unit,
      tier: cfg.tier,
      floor: cfg.floor,
      relativeThreshold: relThreshold,
      baseMedian: firstBaseSpread.median,
      headMedian: firstHeadSpread.median,
      deltaAbs: firstEval.deltaAbs,
      deltaPct: firstEval.deltaPct,
      baseSpread: firstBaseSpread,
      headSpread: firstHeadSpread,
      firstRoundVerdict: firstEval.verdict,
      finalVerdict: firstEval.verdict,
      reason: firstEval.reason,
    };
  }

  const combBaseSpread = summarizeSpread(params.combinedBaseValues);
  const combHeadSpread = summarizeSpread(params.combinedHeadValues);
  const combEval = evaluateMetricVerdict({
    metric: params.metric,
    tier: cfg.tier,
    floor: cfg.floor,
    relativeThreshold: relThreshold,
    lossRegime: params.lossRegime,
    baseMedian: combBaseSpread.median,
    headMedian: combHeadSpread.median,
    baseInsufficient: params.combinedBaseInsufficient ?? params.baseInsufficient,
    headInsufficient: params.combinedHeadInsufficient ?? params.headInsufficient,
    allCpuThrottleVerified:
      params.combinedAllCpuThrottleVerified ?? params.allCpuThrottleVerified,
  });

  const finalVerdict = resolveConfirmedVerdict(firstEval.verdict, combEval.verdict);
  const reason =
    finalVerdict === "UNCONFIRMED (noise)"
      ? `First round was ${firstEval.verdict}, but did not persist after +${COMPARE_CONFIRM_EXTRA_PAIRS} confirmation pairs (combined: ${combEval.verdict}).`
      : combEval.reason;

  return {
    metric: params.metric,
    unit: cfg.unit,
    tier: cfg.tier,
    floor: cfg.floor,
    relativeThreshold: relThreshold,
    baseMedian: combBaseSpread.median,
    headMedian: combHeadSpread.median,
    deltaAbs: combEval.deltaAbs,
    deltaPct: combEval.deltaPct,
    baseSpread: combBaseSpread,
    headSpread: combHeadSpread,
    firstRoundVerdict: firstEval.verdict,
    finalVerdict,
    reason,
  };
}

function fmtSpread(
  spread: { min: number | null; median: number | null; max: number | null },
  unit: string
): string {
  if (spread.min === null || spread.median === null || spread.max === null) {
    return "n/a";
  }
  return `${spread.min.toFixed(1)} / ${spread.median.toFixed(1)} / ${spread.max.toFixed(1)} ${unit}`;
}

export function formatCompareMarkdown(result: CompareResult): string {
  const lines: string[] = [];
  lines.push(`# VitalTest Compare Report`);
  lines.push("");
  lines.push(
    `- **Overall verdict:** \`${result.overallVerdict}\``
  );
  lines.push(
    `- **Preset:** \`${result.environment.preset.name}\` | **Shaping:** \`${result.environment.shapingMethod}\` | **Loss regime:** \`${result.lossRegime}\``
  );
  lines.push(
    `- **Base:** \`${result.base.flowName}\` (${result.base.validPassCount} valid / ${result.base.totalAttempts} attempts)`
  );
  lines.push(
    `- **Head:** \`${result.head.flowName}\` (${result.head.validPassCount} valid / ${result.head.totalAttempts} attempts)`
  );
  lines.push(
    `- **Confirm-on-flag:** triggered=\`${result.confirmOnFlagTriggered}\`, extra pairs run=\`${result.confirmExtraPairsRun}\``
  );
  lines.push(
    `- **Rule:** initial guess \`>${Math.round(result.ruleParameters.relativeThreshold * 100)}%\` AND abs \`> floor\` (time \`${result.ruleParameters.timeFloorMs} ms\`, click \`${result.ruleParameters.clickFloorMs} ms\`, transfer \`${result.ruleParameters.transferFloorKb} KB\`, heap \`${result.ruleParameters.heapFloorMb} MB\` informational)`
  );
  if (result.inconclusiveReason) {
    lines.push("");
    lines.push(`> **INCONCLUSIVE:** ${result.inconclusiveReason}`);
  }
  lines.push("");
  lines.push(
    "| Metric | Tier | Base median | Head median | Δ abs | Δ % | First round | Final verdict | Base min/med/max | Head min/med/max |"
  );
  lines.push("|---|---|---:|---:|---:|---:|---|---|---|---|");
  for (const m of result.metrics) {
    const absStr =
      m.deltaAbs === null
        ? "n/a"
        : `${m.deltaAbs >= 0 ? "+" : ""}${m.deltaAbs.toFixed(1)} ${m.unit}`;
    const pctStr =
      m.deltaPct === null
        ? "n/a"
        : `${m.deltaPct >= 0 ? "+" : ""}${m.deltaPct.toFixed(1)}%`;
    lines.push(
      `| \`${m.metric}\` | ${m.tier} | ${fmtNum(m.baseMedian, ` ${m.unit}`)} | ${fmtNum(m.headMedian, ` ${m.unit}`)} | ${absStr} | ${pctStr} | ${escapeCell(m.firstRoundVerdict)} | **${escapeCell(m.finalVerdict)}** | ${fmtSpread(m.baseSpread, m.unit)} | ${fmtSpread(m.headSpread, m.unit)} |`
    );
  }
  if (result.warnings.length > 0) {
    lines.push("");
    lines.push("**Warnings:**");
    for (const w of result.warnings) {
      lines.push(`- ${escapeCell(w)}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}
