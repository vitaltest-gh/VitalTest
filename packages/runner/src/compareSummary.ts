import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { MetricVerdict, OverallVerdict } from "./compare.schema.js";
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
    firstRoundVerdict: MetricVerdict;
    finalVerdict: MetricVerdict;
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
  perMetric: Record<string, MetricVerdictCounts>;
}

export interface AaEntry {
  condition: string;
  repeat: string;
  result: CompareSummaryInput | null;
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
  overallRegressionCount: number;
  overallDetectionRate: number | null;
  anyUnconfirmedCount: number;
  anyUnconfirmedRate: number | null;
  confirmTriggeredCount: number;
  perMetric: Record<string, MetricVerdictCounts>;
}

export interface AbEntry {
  condition: string;
  variant: string;
  repeat: string;
  result: CompareSummaryInput | null;
}

const INTENDED_METRIC_BY_VARIANT: Record<string, string> = {
  payload: "lcpMs",
  task: "tbtMs",
  click: "clickToPaintMs.add-to-cart",
};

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
    const perMetric: Record<string, MetricVerdictCounts> = {};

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
      if (entry.result.metrics.some((m) => m.finalVerdict === "UNCONFIRMED (noise)")) {
        anyUnconfirmedCount += 1;
      }
      for (const m of entry.result.metrics) {
        const counts = (perMetric[m.metric] ??= emptyCounts());
        addVerdictCount(counts, m.finalVerdict);
      }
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
    const perMetric: Record<string, MetricVerdictCounts> = {};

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
      if (entry.result.metrics.some((m) => m.finalVerdict === "UNCONFIRMED (noise)")) {
        anyUnconfirmedCount += 1;
      }
      if (intendedMetric) {
        const match = entry.result.metrics.find((m) => m.metric === intendedMetric);
        if (match?.finalVerdict === "REGRESSION") {
          intendedRegressionCount += 1;
        } else if (match?.finalVerdict === "UNCONFIRMED (noise)") {
          intendedUnconfirmedCount += 1;
        }
      }
      for (const m of entry.result.metrics) {
        const counts = (perMetric[m.metric] ??= emptyCounts());
        addVerdictCount(counts, m.finalVerdict);
      }
    }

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

export function formatAaSummaryMarkdown(summaries: readonly AaConditionSummary[]): string {
  const lines: string[] = [];
  lines.push("## A/A False-Positive Summary (`vitaltest compare`, same flow both sides)");
  lines.push("");
  lines.push(
    "| Condition | Valid / Total | Missing | Inconclusive | 1st-round any verdict | Final any verdict (FP rate) | Any UNCONFIRMED (noise) | Confirm triggered |"
  );
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const s of summaries) {
    lines.push(
      `| \`${escapeCell(s.condition)}\` | ${s.validComparisons}/${s.totalComparisons} | ${s.missingOrFailed} | ${s.inconclusive} | ${fmtRate(s.firstRoundAnyVerdictCount, s.validComparisons, s.firstRoundAnyVerdictRate)} | ${fmtRate(s.anyVerdictCount, s.validComparisons, s.anyVerdictRate)} | ${fmtRate(s.anyUnconfirmedCount, s.validComparisons, s.anyUnconfirmedRate)} | ${s.confirmTriggeredCount} |`
    );
  }
  lines.push("");
  for (const s of summaries) {
    const metrics = Object.keys(s.perMetric).sort();
    if (metrics.length === 0) continue;
    lines.push(`### Per-metric verdicts: \`${escapeCell(s.condition)}\``);
    lines.push("");
    lines.push(
      "| Metric | REGRESSION | IMPROVEMENT | UNCONFIRMED | UNCHANGED | NO_VERDICT | INFORMATIONAL |"
    );
    lines.push("|---|---:|---:|---:|---:|---:|---:|");
    for (const metric of metrics) {
      const c = s.perMetric[metric]!;
      lines.push(
        `| \`${escapeCell(metric)}\` | ${c.regression} | ${c.improvement} | ${c.unconfirmed} | ${c.unchanged} | ${c.noVerdict} | ${c.informational} |`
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
  lines.push(
    "| Condition | Variant | Intended metric | Valid / Total | Missing | Inconclusive | Intended REGRESSION (detection) | Intended UNCONFIRMED | Overall REGRESSION | Any UNCONFIRMED |"
  );
  lines.push("|---|---|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const s of summaries) {
    lines.push(
      `| \`${escapeCell(s.condition)}\` | \`${escapeCell(s.variant)}\` | \`${escapeCell(s.intendedMetric ?? "n/a")}\` | ${s.validComparisons}/${s.totalComparisons} | ${s.missingOrFailed} | ${s.inconclusive} | ${fmtRate(s.intendedRegressionCount, s.validComparisons, s.intendedDetectionRate)} | ${fmtRate(s.intendedUnconfirmedCount, s.validComparisons, s.intendedUnconfirmedRate)} | ${fmtRate(s.overallRegressionCount, s.validComparisons, s.overallDetectionRate)} | ${fmtRate(s.anyUnconfirmedCount, s.validComparisons, s.anyUnconfirmedRate)} |`
    );
  }
  lines.push("");
  for (const s of summaries) {
    const metrics = Object.keys(s.perMetric).sort();
    if (metrics.length === 0) continue;
    lines.push(
      `### Per-metric verdicts: \`${escapeCell(s.condition)}\` / \`${escapeCell(s.variant)}\``
    );
    lines.push("");
    lines.push(
      "| Metric | REGRESSION | IMPROVEMENT | UNCONFIRMED | UNCHANGED | NO_VERDICT | INFORMATIONAL |"
    );
    lines.push("|---|---:|---:|---:|---:|---:|---:|");
    for (const metric of metrics) {
      const c = s.perMetric[metric]!;
      lines.push(
        `| \`${escapeCell(metric)}\` | ${c.regression} | ${c.improvement} | ${c.unconfirmed} | ${c.unchanged} | ${c.noVerdict} | ${c.informational} |`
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

export function loadAaEntries(rootDir: string): AaEntry[] {
  if (!existsSync(rootDir)) return [];
  const entries: AaEntry[] = [];
  for (const condEntry of readdirSync(rootDir, { withFileTypes: true })) {
    if (!condEntry.isDirectory()) continue;
    const condDir = join(rootDir, condEntry.name);
    for (const repEntry of readdirSync(condDir, { withFileTypes: true })) {
      if (!repEntry.isDirectory() || !repEntry.name.startsWith("rep-")) continue;
      entries.push({
        condition: condEntry.name,
        repeat: repEntry.name,
        result: tryReadCompareJson(join(condDir, repEntry.name, "compare.json")),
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
        entries.push({
          condition: condEntry.name,
          variant: varEntry.name,
          repeat: repEntry.name,
          result: tryReadCompareJson(join(varDir, repEntry.name, "compare.json")),
        });
      }
    }
  }
  return entries;
}
