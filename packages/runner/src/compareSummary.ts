import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { MetricVerdict, OverallVerdict } from "./compare.schema.js";
import { computeMedian } from "./compareCore.js";
import { escapeCell } from "./summarizeResults.js";

/**
 * Minimal structural subset of CompareResult used for A/A and A/B validation summaries.
 */
export interface CompareSummaryInput {
  overallVerdict: OverallVerdict;
  lossRegime: "loss-free" | "low" | "resilience";
  confirmOnFlagTriggered: boolean;
  metrics: Array<{
    metric: string;
    unit?: "ms" | "KB" | "MB" | "count";
    baseMedian?: number | null;
    headMedian?: number | null;
    deltaAbs?: number | null;
    deltaPct?: number | null;
    firstRoundVerdict: MetricVerdict;
    finalVerdict: MetricVerdict;
  }>;
  passes?: Array<{
    side: "base" | "head";
    valid: boolean;
    totalTransferredKb?: number | null;
    documentStatus?: number | null;
    requestCount?: number;
    cpuThrottle: {
      preEffectiveSlowdown: number | null;
      postEffectiveSlowdown: number | null;
    };
  }>;
}

export interface MetricVerdictCounts {
  regression: number;
  improvement: number;
  unconfirmed: number;
  unchanged: number;
  inconclusive: number;
  noVerdict: number;
  informational: number;
}

export interface AaMetricSummary extends MetricVerdictCounts {
  metric: string;
  falsePositiveCount: number;
  falsePositiveRate: number | null;
  medianEffectiveSlowdownRatio: number | null;
}

export interface AaConditionSummary {
  condition: string;
  totalComparisons: number;
  missingOrFailed: number;
  inconclusive: number;
  validComparisons: number;
  firstRoundAnyVerdictCount: number;
  firstRoundAnyVerdictRate: number | null;
  anyVerdictCount: number;
  anyVerdictRate: number | null;
  anyUnconfirmedCount: number;
  anyUnconfirmedRate: number | null;
  confirmTriggeredCount: number;
  tbtMedianCpuSlowdownRatio: number | null;
  perMetric: Record<string, AaMetricSummary>;
}

export interface AaEntry {
  condition: string;
  repeat: string;
  result: CompareSummaryInput | null;
  errorLine?: string | null;
}

export interface AbMetricSummary extends MetricVerdictCounts {
  metric: string;
  unit: string;
  detectionRate: number | null;
  medianDeltaAbs: number | null;
  medianDeltaPct: number | null;
}

export interface AbConditionVariantSummary {
  condition: string;
  variant: string;
  intendedMetric: string | null;
  totalComparisons: number;
  missingOrFailed: number;
  inconclusive: number;
  validComparisons: number;
  intendedRegressionCount: number;
  intendedDetectionRate: number | null;
  intendedUnconfirmedCount: number;
  intendedUnconfirmedRate: number | null;
  intendedMedianDeltaAbs: number | null;
  intendedMedianDeltaPct: number | null;
  intendedUnit: string;
  overallRegressionCount: number;
  overallDetectionRate: number | null;
  anyUnconfirmedCount: number;
  anyUnconfirmedRate: number | null;
  confirmTriggeredCount: number;
  perMetric: Record<string, AbMetricSummary>;
}

export interface MinimumDetectableRow {
  condition: string;
  family: "payload" | "task" | "click";
  intendedMetric: string;
  smallestVariant: string | null;
  detectionRate: number | null;
  checkedVariants: string[];
}

export interface AbEntry {
  condition: string;
  variant: string;
  repeat: string;
  result: CompareSummaryInput | null;
  errorLine?: string | null;
}

export const INTENDED_METRIC_BY_VARIANT: Record<string, string> = {
  payload: "lcpMs",
  "payload-100k": "lcpMs",
  "payload-50k": "lcpMs",
  task: "tbtMs",
  "task-half": "tbtMs",
  click: "clickToPaintMs.add-to-cart",
  "click-10": "clickToPaintMs.add-to-cart",
  "click-5": "clickToPaintMs.add-to-cart",
};

/** Ordered smallest-to-largest per regression family for the minimum-detectable table. */
export const REGRESSION_FAMILY_ORDER: Record<
  "payload" | "task" | "click",
  { intendedMetric: string; variants: readonly string[] }
> = {
  payload: {
    intendedMetric: "lcpMs",
    variants: ["payload-50k", "payload-100k", "payload"],
  },
  task: {
    intendedMetric: "tbtMs",
    variants: ["task-half", "task"],
  },
  click: {
    intendedMetric: "clickToPaintMs.add-to-cart",
    variants: ["click-5", "click-10", "click"],
  },
};

export const MIN_DETECTABLE_THRESHOLD = 0.9;

function emptyCounts(): MetricVerdictCounts {
  return {
    regression: 0,
    improvement: 0,
    unconfirmed: 0,
    unchanged: 0,
    inconclusive: 0,
    noVerdict: 0,
    informational: 0,
  };
}

function addVerdictCount(counts: MetricVerdictCounts, verdict: MetricVerdict): void {
  switch (verdict) {
    case "REGRESSION":
      counts.regression += 1;
      break;
    case "IMPROVEMENT":
      counts.improvement += 1;
      break;
    case "UNCONFIRMED (noise)":
    case "UNCONFIRMED (within noise)":
      counts.unconfirmed += 1;
      break;
    case "UNCHANGED":
      counts.unchanged += 1;
      break;
    case "INCONCLUSIVE":
      counts.inconclusive += 1;
      break;
    case "NO_VERDICT":
      counts.noVerdict += 1;
      break;
    case "INFORMATIONAL":
      counts.informational += 1;
      break;
  }
}

function isVerdict(v: MetricVerdict): boolean {
  return v === "REGRESSION" || v === "IMPROVEMENT";
}

function rate(count: number, denom: number): number | null {
  if (denom <= 0) return null;
  return Number((count / denom).toFixed(4));
}

function fmtRate(count: number, denom: number, r: number | null): string {
  if (r === null) return "n/a";
  return `${count}/${denom} (${(r * 100).toFixed(1)}%)`;
}

function fmtDelta(val: number | null, suffix: string): string {
  if (val === null) return "n/a";
  return `${val >= 0 ? "+" : ""}${val.toFixed(1)}${suffix}`;
}

/**
 * Computes the head/base ratio of median effective CPU slowdown across valid passes
 * in a single comparison: per pass `eff = (pre + post) / 2`, per side median,
 * then `headMedian / baseMedian`.
 */
export function computeCpuSlowdownRatio(
  result: CompareSummaryInput
): number | null {
  if (!result.passes || result.passes.length === 0) return null;
  const sideEffs = (side: "base" | "head") =>
    result.passes!
      .filter((p) => p.side === side && p.valid)
      .map((p) => {
        const pre = p.cpuThrottle.preEffectiveSlowdown;
        const post = p.cpuThrottle.postEffectiveSlowdown;
        if (pre !== null && post !== null) return (pre + post) / 2;
        return pre ?? post;
      })
      .filter((v): v is number => v !== null && Number.isFinite(v) && v > 0);
  const baseMed = computeMedian(sideEffs("base"));
  const headMed = computeMedian(sideEffs("head"));
  if (baseMed === null || headMed === null || baseMed <= 0) return null;
  return Number((headMed / baseMed).toFixed(4));
}

export function summarizeAa(entries: readonly AaEntry[]): AaConditionSummary[] {
  const byCondition = new Map<string, AaEntry[]>();
  for (const entry of entries) {
    const list = byCondition.get(entry.condition) ?? [];
    list.push(entry);
    byCondition.set(entry.condition, list);
  }

  const summaries: AaConditionSummary[] = [];
  for (const condition of [...byCondition.keys()].sort()) {
    const group = byCondition.get(condition)!;
    let missingOrFailed = 0;
    let inconclusive = 0;
    let validComparisons = 0;
    let firstRoundAnyVerdictCount = 0;
    let anyVerdictCount = 0;
    let anyUnconfirmedCount = 0;
    let confirmTriggeredCount = 0;
    const cpuSlowdownRatios: number[] = [];
    const metricCounts: Record<string, MetricVerdictCounts> = {};

    for (const entry of group) {
      if (!entry.result) {
        missingOrFailed += 1;
        continue;
      }
      if (entry.result.overallVerdict === "INCONCLUSIVE") {
        inconclusive += 1;
        continue;
      }
      validComparisons += 1;
      if (entry.result.confirmOnFlagTriggered) {
        confirmTriggeredCount += 1;
      }
      if (entry.result.metrics.some((m) => isVerdict(m.firstRoundVerdict))) {
        firstRoundAnyVerdictCount += 1;
      }
      if (entry.result.metrics.some((m) => isVerdict(m.finalVerdict))) {
        anyVerdictCount += 1;
      }
      if (
        entry.result.metrics.some(
          (m) =>
            m.finalVerdict === "UNCONFIRMED (noise)" ||
            m.finalVerdict === "UNCONFIRMED (within noise)"
        )
      ) {
        anyUnconfirmedCount += 1;
      }
      const ratio = computeCpuSlowdownRatio(entry.result);
      if (ratio !== null) {
        cpuSlowdownRatios.push(ratio);
      }
      for (const m of entry.result.metrics) {
        const counts = (metricCounts[m.metric] ??= emptyCounts());
        addVerdictCount(counts, m.finalVerdict);
      }
    }

    const tbtMedianCpuSlowdownRatio =
      cpuSlowdownRatios.length === 0
        ? null
        : Number(computeMedian(cpuSlowdownRatios)!.toFixed(4));

    const perMetric: Record<string, AaMetricSummary> = {};
    for (const [metric, counts] of Object.entries(metricCounts)) {
      const falsePositiveCount = counts.regression + counts.improvement;
      perMetric[metric] = {
        metric,
        ...counts,
        falsePositiveCount,
        falsePositiveRate: rate(falsePositiveCount, validComparisons),
        medianEffectiveSlowdownRatio:
          metric === "tbtMs" ? tbtMedianCpuSlowdownRatio : null,
      };
    }

    summaries.push({
      condition,
      totalComparisons: group.length,
      missingOrFailed,
      inconclusive,
      validComparisons,
      firstRoundAnyVerdictCount,
      firstRoundAnyVerdictRate: rate(firstRoundAnyVerdictCount, validComparisons),
      anyVerdictCount,
      anyVerdictRate: rate(anyVerdictCount, validComparisons),
      anyUnconfirmedCount,
      anyUnconfirmedRate: rate(anyUnconfirmedCount, validComparisons),
      confirmTriggeredCount,
      tbtMedianCpuSlowdownRatio,
      perMetric,
    });
  }

  return summaries;
}

export function summarizeAb(entries: readonly AbEntry[]): AbConditionVariantSummary[] {
  const byKey = new Map<string, AbEntry[]>();
  for (const entry of entries) {
    const key = `${entry.condition}\0${entry.variant}`;
    const list = byKey.get(key) ?? [];
    list.push(entry);
    byKey.set(key, list);
  }

  const summaries: AbConditionVariantSummary[] = [];
  for (const key of [...byKey.keys()].sort()) {
    const group = byKey.get(key)!;
    const { condition, variant } = group[0]!;
    const intendedMetric = INTENDED_METRIC_BY_VARIANT[variant] ?? null;
    let missingOrFailed = 0;
    let inconclusive = 0;
    let validComparisons = 0;
    let intendedRegressionCount = 0;
    let intendedUnconfirmedCount = 0;
    let overallRegressionCount = 0;
    let anyUnconfirmedCount = 0;
    let confirmTriggeredCount = 0;
    const metricCounts: Record<string, MetricVerdictCounts> = {};
    const metricUnits: Record<string, string> = {};
    const metricAbsDeltas: Record<string, number[]> = {};
    const metricPctDeltas: Record<string, number[]> = {};

    for (const entry of group) {
      if (!entry.result) {
        missingOrFailed += 1;
        continue;
      }
      if (entry.result.overallVerdict === "INCONCLUSIVE") {
        inconclusive += 1;
        continue;
      }
      validComparisons += 1;
      if (entry.result.confirmOnFlagTriggered) {
        confirmTriggeredCount += 1;
      }
      if (entry.result.overallVerdict === "REGRESSION") {
        overallRegressionCount += 1;
      }
      if (
        entry.result.metrics.some(
          (m) =>
            m.finalVerdict === "UNCONFIRMED (noise)" ||
            m.finalVerdict === "UNCONFIRMED (within noise)"
        )
      ) {
        anyUnconfirmedCount += 1;
      }
      if (intendedMetric) {
        const match = entry.result.metrics.find((m) => m.metric === intendedMetric);
        if (match?.finalVerdict === "REGRESSION") {
          intendedRegressionCount += 1;
        } else if (
          match?.finalVerdict === "UNCONFIRMED (noise)" ||
          match?.finalVerdict === "UNCONFIRMED (within noise)"
        ) {
          intendedUnconfirmedCount += 1;
        }
      }
      for (const m of entry.result.metrics) {
        const counts = (metricCounts[m.metric] ??= emptyCounts());
        addVerdictCount(counts, m.finalVerdict);
        if (m.unit) metricUnits[m.metric] = m.unit;
        if (m.deltaAbs !== null && m.deltaAbs !== undefined && Number.isFinite(m.deltaAbs)) {
          (metricAbsDeltas[m.metric] ??= []).push(m.deltaAbs);
        }
        if (m.deltaPct !== null && m.deltaPct !== undefined && Number.isFinite(m.deltaPct)) {
          (metricPctDeltas[m.metric] ??= []).push(m.deltaPct);
        }
      }
    }

    const perMetric: Record<string, AbMetricSummary> = {};
    for (const [metric, counts] of Object.entries(metricCounts)) {
      const unit =
        metricUnits[metric] ??
        (metric === "totalTransferredKb"
          ? "KB"
          : metric === "jsHeapPeakMb"
            ? "MB"
            : "ms");
      perMetric[metric] = {
        metric,
        unit,
        ...counts,
        detectionRate: rate(counts.regression, validComparisons),
        medianDeltaAbs: computeMedian(metricAbsDeltas[metric] ?? []),
        medianDeltaPct: computeMedian(metricPctDeltas[metric] ?? []),
      };
    }

    const intendedSummary = intendedMetric ? perMetric[intendedMetric] : undefined;

    summaries.push({
      condition,
      variant,
      intendedMetric,
      totalComparisons: group.length,
      missingOrFailed,
      inconclusive,
      validComparisons,
      intendedRegressionCount,
      intendedDetectionRate: intendedMetric
        ? rate(intendedRegressionCount, validComparisons)
        : null,
      intendedUnconfirmedCount,
      intendedUnconfirmedRate: intendedMetric
        ? rate(intendedUnconfirmedCount, validComparisons)
        : null,
      intendedMedianDeltaAbs: intendedSummary?.medianDeltaAbs ?? null,
      intendedMedianDeltaPct: intendedSummary?.medianDeltaPct ?? null,
      intendedUnit: intendedSummary?.unit ?? "ms",
      overallRegressionCount,
      overallDetectionRate: rate(overallRegressionCount, validComparisons),
      anyUnconfirmedCount,
      anyUnconfirmedRate: rate(anyUnconfirmedCount, validComparisons),
      confirmTriggeredCount,
      perMetric,
    });
  }

  return summaries;
}

export function computeMinimumDetectable(
  summaries: readonly AbConditionVariantSummary[],
  threshold: number = MIN_DETECTABLE_THRESHOLD
): MinimumDetectableRow[] {
  const conditions = [...new Set(summaries.map((s) => s.condition))].sort();
  const rows: MinimumDetectableRow[] = [];
  for (const condition of conditions) {
    for (const family of ["payload", "task", "click"] as const) {
      const cfg = REGRESSION_FAMILY_ORDER[family];
      const present = cfg.variants
        .map((v) =>
          summaries.find((s) => s.condition === condition && s.variant === v)
        )
        .filter((s): s is AbConditionVariantSummary => s !== undefined);
      if (present.length === 0) continue;
      const hit = present.find(
        (s) =>
          s.intendedDetectionRate !== null && s.intendedDetectionRate >= threshold
      );
      rows.push({
        condition,
        family,
        intendedMetric: cfg.intendedMetric,
        smallestVariant: hit?.variant ?? null,
        detectionRate: hit?.intendedDetectionRate ?? null,
        checkedVariants: present.map((s) => s.variant),
      });
    }
  }
  return rows;
}

export function formatAaSummaryMarkdown(summaries: readonly AaConditionSummary[]): string {
  const lines: string[] = [];
  lines.push("## A/A False-Positive Summary (`vitaltest compare`, same flow both sides)");
  lines.push("");
  lines.push(
    "| Condition | Valid / Total | Missing | Inconclusive | 1st-round any verdict | Final any verdict (FP rate) | Any UNCONFIRMED (noise) | Confirm triggered | `tbtMs` median head/base eff CPU ratio |"
  );
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const s of summaries) {
    const ratioStr =
      s.tbtMedianCpuSlowdownRatio === null
        ? "n/a"
        : `${s.tbtMedianCpuSlowdownRatio.toFixed(3)}x`;
    lines.push(
      `| \`${escapeCell(s.condition)}\` | ${s.validComparisons}/${s.totalComparisons} | ${s.missingOrFailed} | ${s.inconclusive} | ${fmtRate(s.firstRoundAnyVerdictCount, s.validComparisons, s.firstRoundAnyVerdictRate)} | ${fmtRate(s.anyVerdictCount, s.validComparisons, s.anyVerdictRate)} | ${fmtRate(s.anyUnconfirmedCount, s.validComparisons, s.anyUnconfirmedRate)} | ${s.confirmTriggeredCount} | ${ratioStr} |`
    );
  }
  lines.push("");
  for (const s of summaries) {
    const metrics = Object.keys(s.perMetric).sort();
    if (metrics.length === 0) continue;
    lines.push(`### Per-metric A/A false-positive rates: \`${escapeCell(s.condition)}\``);
    lines.push("");
    lines.push(
      "| Metric | FP rate (REGR+IMPR) | REGRESSION | IMPROVEMENT | UNCONFIRMED | UNCHANGED | NO_VERDICT | INFORMATIONAL | Median head/base eff CPU ratio |"
    );
    lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const metric of metrics) {
      const c = s.perMetric[metric]!;
      const ratioStr =
        c.medianEffectiveSlowdownRatio === null
          ? "-"
          : `${c.medianEffectiveSlowdownRatio.toFixed(3)}x`;
      lines.push(
        `| \`${escapeCell(metric)}\` | ${fmtRate(c.falsePositiveCount, s.validComparisons, c.falsePositiveRate)} | ${c.regression} | ${c.improvement} | ${c.unconfirmed} | ${c.unchanged} | ${c.noVerdict} | ${c.informational} | ${ratioStr} |`
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

export function formatAbSummaryMarkdown(
  summaries: readonly AbConditionVariantSummary[]
): string {
  const lines: string[] = [];
  lines.push("## A/B Detection Summary (`vitaltest compare`, base vs `?regress=...`)");
  lines.push("");

  const minRows = computeMinimumDetectable(summaries);
  if (minRows.length > 0) {
    lines.push("### Minimum detectable regression (smallest variant detected in ≥ 90% of valid repeats)");
    lines.push("");
    lines.push("| Condition | Family | Intended metric | Smallest variant (≥ 90%) | Detection rate | Variants checked |");
    lines.push("|---|---|---|---|---:|---|");
    for (const row of minRows) {
      const detStr =
        row.detectionRate === null ? "n/a" : `${(row.detectionRate * 100).toFixed(1)}%`;
      lines.push(
        `| \`${escapeCell(row.condition)}\` | \`${row.family}\` | \`${escapeCell(row.intendedMetric)}\` | ${row.smallestVariant ? `\`${escapeCell(row.smallestVariant)}\`` : "none (≥ 90%)"} | ${detStr} | ${row.checkedVariants.map((v) => `\`${v}\``).join(", ")} |`
      );
    }
    lines.push("");
  }

  lines.push(
    "| Condition | Variant | Intended metric | Valid / Total | Missing | Inconclusive | Intended REGRESSION (detection) | Median Δ abs | Median Δ % | Intended UNCONFIRMED | Overall REGRESSION |"
  );
  lines.push("|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const s of summaries) {
    lines.push(
      `| \`${escapeCell(s.condition)}\` | \`${escapeCell(s.variant)}\` | \`${escapeCell(s.intendedMetric ?? "n/a")}\` | ${s.validComparisons}/${s.totalComparisons} | ${s.missingOrFailed} | ${s.inconclusive} | ${fmtRate(s.intendedRegressionCount, s.validComparisons, s.intendedDetectionRate)} | ${fmtDelta(s.intendedMedianDeltaAbs, ` ${s.intendedUnit}`)} | ${fmtDelta(s.intendedMedianDeltaPct, "%")} | ${fmtRate(s.intendedUnconfirmedCount, s.validComparisons, s.intendedUnconfirmedRate)} | ${fmtRate(s.overallRegressionCount, s.validComparisons, s.overallDetectionRate)} |`
    );
  }
  lines.push("");
  for (const s of summaries) {
    const metrics = Object.keys(s.perMetric).sort();
    if (metrics.length === 0) continue;
    lines.push(
      `### Per-metric verdicts & median deltas: \`${escapeCell(s.condition)}\` / \`${escapeCell(s.variant)}\``
    );
    lines.push("");
    lines.push(
      "| Metric | Detection rate | Median Δ abs | Median Δ % | REGRESSION | IMPROVEMENT | UNCONFIRMED | UNCHANGED | NO_VERDICT | INFORMATIONAL |"
    );
    lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const metric of metrics) {
      const c = s.perMetric[metric]!;
      lines.push(
        `| \`${escapeCell(metric)}\` | ${fmtRate(c.regression, s.validComparisons, c.detectionRate)} | ${fmtDelta(c.medianDeltaAbs, ` ${c.unit}`)} | ${fmtDelta(c.medianDeltaPct, "%")} | ${c.regression} | ${c.improvement} | ${c.unconfirmed} | ${c.unchanged} | ${c.noVerdict} | ${c.informational} |`
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

function tryReadCompareJson(path: string): CompareSummaryInput | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as CompareSummaryInput;
  } catch {
    return null;
  }
}

export function tryReadFirstErrorLine(errorJsonPath: string): string | null {
  if (!existsSync(errorJsonPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(errorJsonPath, "utf8")) as {
      message?: unknown;
    };
    if (typeof parsed.message !== "string") return null;
    const first = parsed.message.split(/\r?\n/)[0]?.trim() ?? "";
    return first.length > 0 ? first : null;
  } catch {
    return null;
  }
}

export function loadAaEntries(rootDir: string): AaEntry[] {
  if (!existsSync(rootDir)) return [];
  const entries: AaEntry[] = [];
  for (const condEntry of readdirSync(rootDir, { withFileTypes: true })) {
    if (!condEntry.isDirectory()) continue;
    const condDir = join(rootDir, condEntry.name);
    for (const repEntry of readdirSync(condDir, { withFileTypes: true })) {
      if (!repEntry.isDirectory() || !repEntry.name.startsWith("rep-")) continue;
      const repDir = join(condDir, repEntry.name);
      const result = tryReadCompareJson(join(repDir, "compare.json"));
      entries.push({
        condition: condEntry.name,
        repeat: repEntry.name,
        result,
        errorLine: result
          ? null
          : tryReadFirstErrorLine(join(repDir, "compare-error.json")),
      });
    }
  }
  return entries;
}

export function loadAbEntries(rootDir: string): AbEntry[] {
  if (!existsSync(rootDir)) return [];
  const entries: AbEntry[] = [];
  for (const condEntry of readdirSync(rootDir, { withFileTypes: true })) {
    if (!condEntry.isDirectory()) continue;
    const condDir = join(rootDir, condEntry.name);
    for (const varEntry of readdirSync(condDir, { withFileTypes: true })) {
      if (!varEntry.isDirectory()) continue;
      const varDir = join(condDir, varEntry.name);
      for (const repEntry of readdirSync(varDir, { withFileTypes: true })) {
        if (!repEntry.isDirectory() || !repEntry.name.startsWith("rep-")) continue;
        const repDir = join(varDir, repEntry.name);
        const result = tryReadCompareJson(join(repDir, "compare.json"));
        entries.push({
          condition: condEntry.name,
          variant: varEntry.name,
          repeat: repEntry.name,
          result,
          errorLine: result
            ? null
            : tryReadFirstErrorLine(join(repDir, "compare-error.json")),
        });
      }
    }
  }
  return entries;
}

export interface RealPageAaEntry {
  repeat: string;
  result: CompareSummaryInput | null;
  errorLine?: string | null;
}

export interface RealPageAaMetricDeltaStats {
  metric: string;
  unit: string;
  n: number;
  medianAbs: number | null;
  minAbs: number | null;
  maxAbs: number | null;
  medianPct: number | null;
  minPct: number | null;
  maxPct: number | null;
  firstRoundVerdictCount: number;
  finalVerdictCount: number;
}

export interface RealPageAaRunRow {
  repeat: string;
  overallVerdict: string;
  baseStatuses: string;
  headStatuses: string;
  baseMedianKb: number | null;
  headMedianKb: number | null;
  bytesDiffered: boolean | null;
  requestCount: number;
  firstRoundFlagMetrics: string[];
  finalFlagMetrics: string[];
  errorLine: string | null;
}

export interface RealPageAaSummary {
  totalComparisons: number;
  missingOrFailed: number;
  inconclusive: number;
  validComparisons: number;
  firstRoundAnyVerdictCount: number;
  firstRoundAnyVerdictRate: number | null;
  finalAnyVerdictCount: number;
  finalAnyVerdictRate: number | null;
  firstRoundFlagMetricCounts: Record<string, number>;
  finalFlagMetricCounts: Record<string, number>;
  totalRequests: number;
  bytesDifferedRuns: number;
  perMetric: RealPageAaMetricDeltaStats[];
  runs: RealPageAaRunRow[];
}

function summarizeStatuses(
  passes: NonNullable<CompareSummaryInput["passes"]>,
  side: "base" | "head"
): string {
  const statuses = [
    ...new Set(
      passes
        .filter((p) => p.side === side && p.documentStatus !== undefined && p.documentStatus !== null)
        .map((p) => String(p.documentStatus))
    ),
  ];
  return statuses.length === 0 ? "n/a" : statuses.join(",");
}

export function summarizeRealPageAa(
  entries: readonly RealPageAaEntry[]
): RealPageAaSummary {
  let missingOrFailed = 0;
  let inconclusive = 0;
  let validComparisons = 0;
  let firstRoundAnyVerdictCount = 0;
  let finalAnyVerdictCount = 0;
  let totalRequests = 0;
  let bytesDifferedRuns = 0;
  const firstRoundFlagMetricCounts: Record<string, number> = {};
  const finalFlagMetricCounts: Record<string, number> = {};
  const metricBuckets = new Map<
    string,
    {
      unit: string;
      abs: number[];
      pct: number[];
      firstRoundVerdictCount: number;
      finalVerdictCount: number;
    }
  >();
  const runs: RealPageAaRunRow[] = [];

  for (const entry of [...entries].sort((a, b) => a.repeat.localeCompare(b.repeat))) {
    if (!entry.result) {
      missingOrFailed += 1;
      runs.push({
        repeat: entry.repeat,
        overallVerdict: "MISSING/FAILED",
        baseStatuses: "n/a",
        headStatuses: "n/a",
        baseMedianKb: null,
        headMedianKb: null,
        bytesDiffered: null,
        requestCount: 0,
        firstRoundFlagMetrics: [],
        finalFlagMetrics: [],
        errorLine: entry.errorLine ?? null,
      });
      continue;
    }

    const passes = entry.result.passes ?? [];
    const runRequests = passes.reduce((sum, p) => sum + (p.requestCount ?? 0), 0);
    totalRequests += runRequests;

    const transferMetric = entry.result.metrics.find(
      (m) => m.metric === "totalTransferredKb"
    );
    const baseMedianKb = transferMetric?.baseMedian ?? null;
    const headMedianKb = transferMetric?.headMedian ?? null;
    const bytesDiffered =
      baseMedianKb !== null && headMedianKb !== null
        ? Math.abs(headMedianKb - baseMedianKb) > 0.01
        : null;
    if (bytesDiffered === true) {
      bytesDifferedRuns += 1;
    }

    const firstRoundFlagMetrics = entry.result.metrics
      .filter((m) => isVerdict(m.firstRoundVerdict))
      .map((m) => m.metric);
    const finalFlagMetrics = entry.result.metrics
      .filter((m) => isVerdict(m.finalVerdict))
      .map((m) => m.metric);

    runs.push({
      repeat: entry.repeat,
      overallVerdict: entry.result.overallVerdict,
      baseStatuses: summarizeStatuses(passes, "base"),
      headStatuses: summarizeStatuses(passes, "head"),
      baseMedianKb,
      headMedianKb,
      bytesDiffered,
      requestCount: runRequests,
      firstRoundFlagMetrics,
      finalFlagMetrics,
      errorLine: null,
    });

    if (entry.result.overallVerdict === "INCONCLUSIVE") {
      inconclusive += 1;
      continue;
    }

    validComparisons += 1;
    if (firstRoundFlagMetrics.length > 0) {
      firstRoundAnyVerdictCount += 1;
      for (const m of firstRoundFlagMetrics) {
        firstRoundFlagMetricCounts[m] = (firstRoundFlagMetricCounts[m] ?? 0) + 1;
      }
    }
    if (finalFlagMetrics.length > 0) {
      finalAnyVerdictCount += 1;
      for (const m of finalFlagMetrics) {
        finalFlagMetricCounts[m] = (finalFlagMetricCounts[m] ?? 0) + 1;
      }
    }

    for (const m of entry.result.metrics) {
      const unit =
        m.unit ??
        (m.metric === "totalTransferredKb"
          ? "KB"
          : m.metric === "jsHeapPeakMb"
            ? "MB"
            : m.metric === "longTaskCount"
              ? "count"
              : "ms");
      const bucket = metricBuckets.get(m.metric) ?? {
        unit,
        abs: [],
        pct: [],
        firstRoundVerdictCount: 0,
        finalVerdictCount: 0,
      };
      if (m.deltaAbs !== null && m.deltaAbs !== undefined && Number.isFinite(m.deltaAbs)) {
        bucket.abs.push(m.deltaAbs);
      }
      if (m.deltaPct !== null && m.deltaPct !== undefined && Number.isFinite(m.deltaPct)) {
        bucket.pct.push(m.deltaPct);
      }
      if (isVerdict(m.firstRoundVerdict)) {
        bucket.firstRoundVerdictCount += 1;
      }
      if (isVerdict(m.finalVerdict)) {
        bucket.finalVerdictCount += 1;
      }
      metricBuckets.set(m.metric, bucket);
    }
  }

  const perMetric: RealPageAaMetricDeltaStats[] = [...metricBuckets.keys()]
    .sort()
    .map((metric) => {
      const b = metricBuckets.get(metric)!;
      return {
        metric,
        unit: b.unit,
        n: Math.max(b.abs.length, b.pct.length),
        medianAbs: computeMedian(b.abs),
        minAbs: b.abs.length === 0 ? null : Math.min(...b.abs),
        maxAbs: b.abs.length === 0 ? null : Math.max(...b.abs),
        medianPct: computeMedian(b.pct),
        minPct: b.pct.length === 0 ? null : Math.min(...b.pct),
        maxPct: b.pct.length === 0 ? null : Math.max(...b.pct),
        firstRoundVerdictCount: b.firstRoundVerdictCount,
        finalVerdictCount: b.finalVerdictCount,
      };
    });

  return {
    totalComparisons: entries.length,
    missingOrFailed,
    inconclusive,
    validComparisons,
    firstRoundAnyVerdictCount,
    firstRoundAnyVerdictRate: rate(firstRoundAnyVerdictCount, validComparisons),
    finalAnyVerdictCount,
    finalAnyVerdictRate: rate(finalAnyVerdictCount, validComparisons),
    firstRoundFlagMetricCounts,
    finalFlagMetricCounts,
    totalRequests,
    bytesDifferedRuns,
    perMetric,
    runs,
  };
}

function fmtMetricCounts(counts: Record<string, number>): string {
  const keys = Object.keys(counts).sort();
  if (keys.length === 0) return "none";
  return keys.map((k) => `\`${k}\` (${counts[k]})`).join(", ");
}

export function formatRealPageAaSummaryMarkdown(
  summary: RealPageAaSummary
): string {
  const lines: string[] = [];
  lines.push("## Real-Page A/A Summary (authorized sites only, `--max-parallel 1`)");
  lines.push("");
  lines.push(
    `- **Valid / Total comparisons:** ${summary.validComparisons}/${summary.totalComparisons} (missing/failed: ${summary.missingOrFailed}, inconclusive: ${summary.inconclusive})`
  );
  lines.push(
    `- **Total HTTP requests recorded across all passes:** ${summary.totalRequests}`
  );
  lines.push(
    `- **Runs where base vs head median bytes differed (>0.01 KB):** ${summary.bytesDifferedRuns}/${summary.totalComparisons}`
  );
  lines.push(
    `- **First-round any verdict:** ${fmtRate(summary.firstRoundAnyVerdictCount, summary.validComparisons, summary.firstRoundAnyVerdictRate)} — metrics: ${fmtMetricCounts(summary.firstRoundFlagMetricCounts)}`
  );
  lines.push(
    `- **Final any verdict:** ${fmtRate(summary.finalAnyVerdictCount, summary.validComparisons, summary.finalAnyVerdictRate)} — metrics: ${fmtMetricCounts(summary.finalFlagMetricCounts)}`
  );
  lines.push("");
  lines.push("### Delta distribution (`head - base`) across valid comparisons");
  lines.push("");
  lines.push(
    "| Metric | n | Median Δ abs | Min / Max Δ abs | Median Δ % | Min / Max Δ % | 1st-round verdicts | Final verdicts |"
  );
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const m of summary.perMetric) {
    const absRange =
      m.minAbs === null || m.maxAbs === null
        ? "n/a"
        : `${fmtDelta(m.minAbs, "")} / ${fmtDelta(m.maxAbs, ` ${m.unit}`)}`;
    const pctRange =
      m.minPct === null || m.maxPct === null
        ? "n/a"
        : `${fmtDelta(m.minPct, "%")} / ${fmtDelta(m.maxPct, "%")}`;
    lines.push(
      `| \`${escapeCell(m.metric)}\` | ${m.n} | ${fmtDelta(m.medianAbs, ` ${m.unit}`)} | ${absRange} | ${fmtDelta(m.medianPct, "%")} | ${pctRange} | ${m.firstRoundVerdictCount} | ${m.finalVerdictCount} |`
    );
  }
  lines.push("");
  lines.push("### Per-run details");
  lines.push("");
  lines.push(
    "| Repeat | Overall verdict | Base HTTP status | Head HTTP status | Base med KB | Head med KB | Bytes differed? | Requests | Flagged (1st → final) | Error |"
  );
  lines.push("|---|---|---|---|---:|---:|---|---:|---|---|");
  for (const r of summary.runs) {
    const bKb = r.baseMedianKb === null ? "n/a" : r.baseMedianKb.toFixed(1);
    const hKb = r.headMedianKb === null ? "n/a" : r.headMedianKb.toFixed(1);
    const diffStr =
      r.bytesDiffered === null ? "n/a" : r.bytesDiffered ? "yes" : "no";
    const flags = `${r.firstRoundFlagMetrics.join(",") || "none"} → ${r.finalFlagMetrics.join(",") || "none"}`;
    lines.push(
      `| \`${escapeCell(r.repeat)}\` | \`${escapeCell(r.overallVerdict)}\` | ${escapeCell(r.baseStatuses)} | ${escapeCell(r.headStatuses)} | ${bKb} | ${hKb} | ${diffStr} | ${r.requestCount} | ${escapeCell(flags)} | ${r.errorLine ? escapeCell(r.errorLine) : "-"} |`
    );
  }
  lines.push("");
  return lines.join("\n");
}

export function loadRealPageAaEntries(rootDir: string): RealPageAaEntry[] {
  if (!existsSync(rootDir)) return [];
  const entries: RealPageAaEntry[] = [];
  for (const repEntry of readdirSync(rootDir, { withFileTypes: true })) {
    if (!repEntry.isDirectory() || !repEntry.name.startsWith("rep-")) continue;
    const repDir = join(rootDir, repEntry.name);
    const result = tryReadCompareJson(join(repDir, "compare.json"));
    entries.push({
      repeat: repEntry.name,
      result,
      errorLine: result
        ? null
        : tryReadFirstErrorLine(join(repDir, "compare-error.json")),
    });
  }
  return entries;
}
