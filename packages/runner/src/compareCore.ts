import {
  COMPARE_CONFIRM_EXTRA_PAIRS,
  COMPARE_LOW_LOSS_MAX_PCT,
  COMPARE_SEPARATION_ALPHA,
  getMetricRuleConfig,
  type MetricTier,
  type RegimePolicy,
} from "./compareConfig.js";
import type {
  CompareMetricResult,
  CompareResult,
  LossRegime,
  MetricVerdict,
  OverallVerdict,
} from "./compare.schema.js";
import { mannWhitneyU } from "./separation.js";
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
  lossRegime: LossRegime;
  baseMedian: number | null;
  headMedian: number | null;
  baseInsufficient: boolean;
  headInsufficient: boolean;
  allCpuThrottleVerified: boolean;
  allTransferVerified?: boolean;
  tier?: MetricTier;
  floor?: number;
  relativeThreshold?: number;
  regimePolicy?: RegimePolicy;
}

/**
 * Pure per-metric verdict rule (higher is worse for all v1 VitalTest metrics).
 * Reads defaults from `getMetricRuleConfig(input.metric)` when overrides are omitted.
 * - "informational" policy always returns INFORMATIONAL.
 * - "noVerdict" policy (e.g. resilience >1% loss) always returns NO_VERDICT.
 * - Missing medians or insufficient valid passes on either side return INCONCLUSIVE.
 * - cpu-gated metrics (tbtMs) return NO_VERDICT unless CPU throttle was verified
 *   on EVERY counted pass.
 * - Zero baseline: 0 -> 0 is UNCHANGED; 0 -> >floor is REGRESSION (relative delta = +inf);
 *   0 -> <=floor is UNCHANGED.
 * - Otherwise REGRESSION if (head - base) > floor AND (head - base) / base > relThreshold;
 *   IMPROVEMENT symmetrically; else UNCHANGED.
 * - "confirmRequired" policy stays verdict-capable on round 1 so confirm-on-flag executes
 *   and sets `confirmRequired: true`.
 */
export function evaluateMetricVerdict(input: EvaluateMetricVerdictInput): {
  verdict: MetricVerdict;
  regimePolicy: RegimePolicy;
  confirmRequired: boolean;
  deltaAbs: number | null;
  deltaPct: number | null;
  reason: string | null;
} {
  const rule = getMetricRuleConfig(input.metric);
  const tier = input.tier ?? rule.tier;
  const floor = input.floor ?? rule.absFloor;
  const relThreshold = input.relativeThreshold ?? rule.relThreshold;
  const regimePolicy = input.regimePolicy ?? rule.regimes[input.lossRegime];
  const confirmRequired = regimePolicy === "confirmRequired";

  const hasNonFiniteMedian =
    (input.baseMedian !== null && !Number.isFinite(input.baseMedian)) ||
    (input.headMedian !== null && !Number.isFinite(input.headMedian));

  const deltaAbs =
    input.baseMedian !== null &&
    input.headMedian !== null &&
    Number.isFinite(input.baseMedian) &&
    Number.isFinite(input.headMedian)
      ? Number((input.headMedian - input.baseMedian).toFixed(4))
      : null;
  const deltaPct =
    input.baseMedian !== null &&
    input.headMedian !== null &&
    Number.isFinite(input.baseMedian) &&
    Number.isFinite(input.headMedian) &&
    input.baseMedian !== 0
      ? Number(
          (((input.headMedian - input.baseMedian) / input.baseMedian) * 100).toFixed(
            2
          )
        )
      : null;

  if (tier === "informational" || regimePolicy === "informational") {
    return {
      verdict: "INFORMATIONAL",
      regimePolicy,
      confirmRequired: false,
      deltaAbs,
      deltaPct,
      reason: "Informational metric only (never emits a verdict).",
    };
  }

  if (regimePolicy === "noVerdict") {
    return {
      verdict: "NO_VERDICT",
      regimePolicy,
      confirmRequired: false,
      deltaAbs,
      deltaPct,
      reason: `No verdict in "${input.lossRegime}" loss regime: range shown only.`,
    };
  }

  if (hasNonFiniteMedian) {
    return {
      verdict: "NO_VERDICT",
      regimePolicy,
      confirmRequired: false,
      deltaAbs: null,
      deltaPct: null,
      reason: "Excluded non-finite value(s) (NaN/Infinity) detected; failing closed to NO_VERDICT.",
    };
  }

  if (input.baseInsufficient || input.headInsufficient) {
    return {
      verdict: "INCONCLUSIVE",
      regimePolicy,
      confirmRequired,
      deltaAbs,
      deltaPct,
      reason: "One or both sides had too few valid passes.",
    };
  }

  if (input.baseMedian === null || input.headMedian === null) {
    return {
      verdict: "INCONCLUSIVE",
      regimePolicy,
      confirmRequired,
      deltaAbs: null,
      deltaPct: null,
      reason: "Missing median on base or head side.",
    };
  }

  if (tier === "cpu-gated" && !input.allCpuThrottleVerified) {
    return {
      verdict: "NO_VERDICT",
      regimePolicy,
      confirmRequired,
      deltaAbs,
      deltaPct,
      reason:
        "CPU throttle was not verified on every counted pass; tbtMs verdict suppressed.",
    };
  }

  if (
    input.metric === "totalTransferredKb" &&
    input.allTransferVerified === false
  ) {
    return {
      verdict: "NO_VERDICT",
      regimePolicy,
      confirmRequired: false,
      deltaAbs,
      deltaPct,
      reason:
        "HAR/CDP transfer reconciliation MISMATCH on one or more counted passes; totalTransferredKb verdict suppressed.",
    };
  }

  const diff = input.headMedian - input.baseMedian;
  const confirmNote = confirmRequired
    ? " Requires confirm-on-flag in low-loss regime."
    : "";

  if (input.baseMedian === 0) {
    if (diff > floor) {
      return {
        verdict: "REGRESSION",
        regimePolicy,
        confirmRequired,
        deltaAbs,
        deltaPct: null,
        reason: `Zero baseline increased by ${diff.toFixed(1)} (> floor ${floor}).${confirmNote}`,
      };
    }
    return {
      verdict: "UNCHANGED",
      regimePolicy,
      confirmRequired,
      deltaAbs,
      deltaPct: input.headMedian === 0 ? 0 : null,
      reason:
        input.headMedian === 0
          ? null
          : `Zero baseline increased by ${diff.toFixed(1)} (<= floor ${floor}).`,
    };
  }

  const relDiff = diff / Math.abs(input.baseMedian);
  if (diff > floor && relDiff > relThreshold) {
    return {
      verdict: "REGRESSION",
      regimePolicy,
      confirmRequired,
      deltaAbs,
      deltaPct,
      reason: confirmRequired ? confirmNote.trim() : null,
    };
  }
  if (diff < -floor && -relDiff > relThreshold) {
    return {
      verdict: "IMPROVEMENT",
      regimePolicy,
      confirmRequired,
      deltaAbs,
      deltaPct,
      reason: confirmRequired ? confirmNote.trim() : null,
    };
  }
  return {
    verdict: "UNCHANGED",
    regimePolicy,
    confirmRequired,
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
  combinedRound: MetricVerdict,
  separationFlag: boolean | null = null
): MetricVerdict {
  if (
    combinedRound === "INCONCLUSIVE" &&
    firstRound !== "INFORMATIONAL" &&
    firstRound !== "NO_VERDICT"
  ) {
    return "INCONCLUSIVE";
  }
  if (firstRound === "REGRESSION" || firstRound === "IMPROVEMENT") {
    if (combinedRound !== firstRound) {
      return "UNCONFIRMED (noise)";
    }
    if (separationFlag === false) {
      return "UNCONFIRMED (within noise)";
    }
    return firstRound;
  }
  return firstRound;
}

export function isActionableVerdict(verdict: MetricVerdict): boolean {
  return verdict === "REGRESSION" || verdict === "IMPROVEMENT";
}

export function isUnconfirmedVerdict(verdict: MetricVerdict | OverallVerdict): boolean {
  return (
    verdict === "UNCONFIRMED (noise)" ||
    verdict === "UNCONFIRMED (within noise)"
  );
}

export function computeOverallVerdict(params: {
  lossRegime: LossRegime;
  baseInsufficient: boolean;
  headInsufficient: boolean;
  targetUnmeasurable?: boolean;
  metrics: ReadonlyArray<{ finalVerdict: MetricVerdict }>;
}): OverallVerdict {
  if (params.targetUnmeasurable) {
    return "UNMEASURABLE";
  }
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
  if (params.metrics.some((m) => m.finalVerdict === "UNCONFIRMED (within noise)")) {
    return "UNCONFIRMED (within noise)";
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
  allTransferVerified?: boolean;
  relativeThreshold?: number;
  floor?: number;
  regimePolicy?: RegimePolicy;
  separationAlpha?: number;
  combinedBaseValues?: readonly (number | null)[];
  combinedHeadValues?: readonly (number | null)[];
  combinedAllCpuThrottleVerified?: boolean;
  combinedAllTransferVerified?: boolean;
  combinedBaseInsufficient?: boolean;
  combinedHeadInsufficient?: boolean;
}): CompareMetricResult {
  const rule = getMetricRuleConfig(params.metric);
  const floor = params.floor ?? rule.absFloor;
  const relThreshold = params.relativeThreshold ?? rule.relThreshold;
  const regimePolicy = params.regimePolicy ?? rule.regimes[params.lossRegime];
  const alpha = params.separationAlpha ?? COMPARE_SEPARATION_ALPHA;

  const firstBaseSpread = summarizeSpread(params.baseValues);
  const firstHeadSpread = summarizeSpread(params.headValues);
  const countNonFinite = (vals: readonly (number | null)[]) =>
    vals.filter((v) => v !== null && !Number.isFinite(v)).length;
  const firstNonFinite =
    countNonFinite(params.baseValues) + countNonFinite(params.headValues);
  const firstEvalRaw = evaluateMetricVerdict({
    metric: params.metric,
    tier: rule.tier,
    floor,
    relativeThreshold: relThreshold,
    regimePolicy,
    lossRegime: params.lossRegime,
    baseMedian: firstBaseSpread.median,
    headMedian: firstHeadSpread.median,
    baseInsufficient: params.baseInsufficient,
    headInsufficient: params.headInsufficient,
    allCpuThrottleVerified: params.allCpuThrottleVerified,
    allTransferVerified: params.allTransferVerified,
  });
  const firstEval =
    firstNonFinite > 0 &&
    rule.tier !== "informational" &&
    regimePolicy !== "informational"
      ? {
          ...firstEvalRaw,
          verdict: "NO_VERDICT" as MetricVerdict,
          confirmRequired: false,
          reason: `Excluded ${firstNonFinite} non-finite value(s) (NaN/Infinity); failing closed to NO_VERDICT.`,
        }
      : firstEvalRaw;

  if (
    params.combinedBaseValues === undefined ||
    params.combinedHeadValues === undefined
  ) {
    const sep = mannWhitneyU(params.baseValues, params.headValues);
    const separationFlag = sep.pValue === null ? null : sep.pValue < alpha;
    return {
      metric: params.metric,
      unit: rule.unit,
      tier: rule.tier,
      regimePolicy: firstEval.regimePolicy,
      confirmRequired: firstEval.confirmRequired,
      floor,
      relativeThreshold: relThreshold,
      baseMedian: firstBaseSpread.median,
      headMedian: firstHeadSpread.median,
      deltaAbs: firstEval.deltaAbs,
      deltaPct: firstEval.deltaPct,
      nBase: sep.nBase,
      nHead: sep.nHead,
      pValue: sep.pValue === null ? null : Number(sep.pValue.toFixed(6)),
      practicalFlag: isActionableVerdict(firstEval.verdict),
      separationFlag,
      baseSpread: firstBaseSpread,
      headSpread: firstHeadSpread,
      firstRoundVerdict: firstEval.verdict,
      finalVerdict: firstEval.verdict,
      reason: firstEval.reason,
    };
  }

  const combBaseSpread = summarizeSpread(params.combinedBaseValues);
  const combHeadSpread = summarizeSpread(params.combinedHeadValues);
  const combNonFinite =
    countNonFinite(params.combinedBaseValues) +
    countNonFinite(params.combinedHeadValues);
  const combEvalRaw = evaluateMetricVerdict({
    metric: params.metric,
    tier: rule.tier,
    floor,
    relativeThreshold: relThreshold,
    regimePolicy,
    lossRegime: params.lossRegime,
    baseMedian: combBaseSpread.median,
    headMedian: combHeadSpread.median,
    baseInsufficient: params.combinedBaseInsufficient ?? params.baseInsufficient,
    headInsufficient: params.combinedHeadInsufficient ?? params.headInsufficient,
    allCpuThrottleVerified:
      params.combinedAllCpuThrottleVerified ?? params.allCpuThrottleVerified,
    allTransferVerified:
      params.combinedAllTransferVerified ?? params.allTransferVerified,
  });
  const combEval =
    combNonFinite > 0 &&
    rule.tier !== "informational" &&
    regimePolicy !== "informational"
      ? {
          ...combEvalRaw,
          verdict: "NO_VERDICT" as MetricVerdict,
          confirmRequired: false,
          reason: `Excluded ${combNonFinite} non-finite value(s) (NaN/Infinity); failing closed to NO_VERDICT.`,
        }
      : combEvalRaw;

  const sep = mannWhitneyU(params.combinedBaseValues, params.combinedHeadValues);
  const separationFlag = sep.pValue === null ? null : sep.pValue < alpha;
  const finalVerdict = resolveConfirmedVerdict(
    firstEval.verdict,
    combEval.verdict,
    separationFlag
  );
  const reason =
    finalVerdict === "UNCONFIRMED (noise)"
      ? `First round was ${firstEval.verdict}, but did not persist after +${COMPARE_CONFIRM_EXTRA_PAIRS} confirmation pairs (combined: ${combEval.verdict}).`
      : finalVerdict === "UNCONFIRMED (within noise)"
        ? `Practical rule held (${combEval.verdict}), but base vs head distributions were not separated (p=${sep.pValue?.toFixed(4) ?? "n/a"} >= alpha=${alpha}).`
        : combEval.reason;

  return {
    metric: params.metric,
    unit: rule.unit,
    tier: rule.tier,
    regimePolicy: combEval.regimePolicy,
    confirmRequired: combEval.confirmRequired,
    floor,
    relativeThreshold: relThreshold,
    baseMedian: combBaseSpread.median,
    headMedian: combHeadSpread.median,
    deltaAbs: combEval.deltaAbs,
    deltaPct: combEval.deltaPct,
    nBase: sep.nBase,
    nHead: sep.nHead,
    pValue: sep.pValue === null ? null : Number(sep.pValue.toFixed(6)),
    practicalFlag: isActionableVerdict(combEval.verdict),
    separationFlag,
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
  lines.push(`- **Overall verdict:** \`${result.overallVerdict}\``);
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
    `- **Rules:** per-metric thresholds (unchanged) + Mann-Whitney U separation \`p < ${result.ruleParameters.separationAlpha}\` on combined passes after confirm round (unvalidated).`
  );
  if (result.inconclusiveReason) {
    lines.push("");
    lines.push(`> **INCONCLUSIVE:** ${result.inconclusiveReason}`);
  }
  lines.push("");
  lines.push(
    "| Metric | Rule | n (B/H) | Base median | Head median | Δ abs | Δ % | p-value | Pract / Sep | First round | Final verdict | Base min/med/max | Head min/med/max |"
  );
  lines.push("|---|---|---:|---:|---:|---:|---:|---:|---|---|---|---|---|");
  for (const m of result.metrics) {
    const absStr =
      m.deltaAbs === null
        ? "n/a"
        : `${m.deltaAbs >= 0 ? "+" : ""}${m.deltaAbs.toFixed(1)} ${m.unit}`;
    const pctStr =
      m.deltaPct === null
        ? "n/a"
        : `${m.deltaPct >= 0 ? "+" : ""}${m.deltaPct.toFixed(1)}%`;
    const pStr = m.pValue === null ? "n/a" : m.pValue.toFixed(4);
    const flagsStr = `${m.practicalFlag ? "Y" : "N"} / ${m.separationFlag === null ? "n/a" : m.separationFlag ? "Y" : "N"}`;
    const ruleLabel =
      m.tier === "informational"
        ? "informational"
        : `>${Math.round(m.relativeThreshold * 100)}% & >${m.floor} ${m.unit}${m.confirmRequired ? " (confirmReq)" : ""}`;
    lines.push(
      `| \`${m.metric}\` | ${escapeCell(ruleLabel)} | ${m.nBase}/${m.nHead} | ${fmtNum(m.baseMedian, ` ${m.unit}`)} | ${fmtNum(m.headMedian, ` ${m.unit}`)} | ${absStr} | ${pctStr} | ${pStr} | ${flagsStr} | ${escapeCell(m.firstRoundVerdict)} | **${escapeCell(m.finalVerdict)}** | ${fmtSpread(m.baseSpread, m.unit)} | ${fmtSpread(m.headSpread, m.unit)} |`
    );
  }
  if (result.lcpDiagnostics) {
    const b = result.lcpDiagnostics.base;
    const h = result.lcpDiagnostics.head;
    lines.push("");
    lines.push("### LCP Diagnostics (informational)");
    lines.push("");
    lines.push("| Side | TTFB med | Resource load delay med | Resource load dur med | Render delay med | Distinct elements | Changed passes |");
    lines.push("|---|---:|---:|---:|---:|---:|---:|");
    lines.push(
      `| base | ${fmtNum(b.ttfbMs, " ms")} | ${fmtNum(b.resourceLoadDelayMs, " ms")} | ${fmtNum(b.resourceLoadDurationMs, " ms")} | ${fmtNum(b.elementRenderDelayMs, " ms")} | ${b.distinctElements} | ${b.changedPasses} |`
    );
    lines.push(
      `| head | ${fmtNum(h.ttfbMs, " ms")} | ${fmtNum(h.resourceLoadDelayMs, " ms")} | ${fmtNum(h.resourceLoadDurationMs, " ms")} | ${fmtNum(h.elementRenderDelayMs, " ms")} | ${h.distinctElements} | ${h.changedPasses} |`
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
