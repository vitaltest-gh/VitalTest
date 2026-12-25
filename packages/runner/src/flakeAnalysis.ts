import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  UNSTABLE_MIN_SPREAD_KB,
  UNSTABLE_MIN_SPREAD_MB,
  UNSTABLE_MIN_SPREAD_MS,
} from "./aggregate.js";

export const FLAKE_METRICS = [
  "lcpMs",
  "fcpMs",
  "tbtMs",
  "clickToPaintMs.search",
  "clickToPaintMs.add-to-cart",
  "totalTransferredKb",
  "jsHeapPeakMb",
] as const;

export type FlakeMetricKey = (typeof FLAKE_METRICS)[number];

export const FALSE_ALARM_THRESHOLDS = [0.1, 0.2, 0.3, 0.5] as const;

/** Absolute difference floors reused from aggregate.ts UNSTABLE_MIN_SPREAD_* constants. */
export const METRIC_ABS_FLOORS: Record<FlakeMetricKey, number> = {
  lcpMs: UNSTABLE_MIN_SPREAD_MS,
  fcpMs: UNSTABLE_MIN_SPREAD_MS,
  tbtMs: UNSTABLE_MIN_SPREAD_MS,
  "clickToPaintMs.search": UNSTABLE_MIN_SPREAD_MS,
  "clickToPaintMs.add-to-cart": UNSTABLE_MIN_SPREAD_MS,
  totalTransferredKb: UNSTABLE_MIN_SPREAD_KB,
  jsHeapPeakMb: UNSTABLE_MIN_SPREAD_MB,
};

export interface FalseAlarmCell {
  alarms: number;
  pairs: number;
  rate: number | null;
}

export interface FlakeJobMetadata {
  cpuModels: string[];
  cpuModel: string | null;
  medianBaselineMs: number | null;
  baselineSamplesMs: number[];
}

export interface FlakeRunRecord {
  runId: string;
  exitCode: number | null;
  results: {
    passCount: number;
    validPassCount: number;
    insufficientValidPasses: boolean;
    metrics: {
      lcpMs: { median: number | null };
      fcpMs: { median: number | null };
      tbtMs: { median: number | null };
      totalTransferredKb: { median: number | null };
      jsHeapPeakMb: { median: number | null };
      clickToPaintMs: Record<string, { median: number | null }>;
    };
    passes: Array<{
      cpuThrottle: {
        baselineMs?: number | null;
        cpuThrottleVerified: boolean;
      };
    }>;
    environment?: {
      host?: {
        cpuModel?: string;
      };
    };
  } | null;
}

export interface FlakeMetricStats {
  metric: FlakeMetricKey;
  absFloor: number;
  totalRuns: number;
  n: number;
  validRunRate: number;
  mean: number | null;
  median: number | null;
  stdev: number | null;
  cv: number | null;
  min: number | null;
  max: number | null;
  relRangeP90P10: number | null;
  values: number[];
  falseAlarmRates: Record<string, FalseAlarmCell>;
  combinedFalseAlarmRates: Record<string, FalseAlarmCell>;
}

export interface FlakeConditionAnalysis {
  condition: string;
  totalRuns: number;
  runsWithResults: number;
  nonzeroExitRuns: number;
  insufficientValidPassRuns: number;
  totalAttempts: number;
  invalidThrottleAttempts: number;
  invalidThrottleShare: number | null;
  meanAttemptsPerRun: number | null;
  metrics: FlakeMetricStats[];
}

export interface FlakeAnalysisReport {
  generatedAt: string;
  job: FlakeJobMetadata;
  thresholds: number[];
  conditions: FlakeConditionAnalysis[];
}

/**
 * Type-7 linear interpolation quantile (matches numpy.percentile / pandas.Series.quantile).
 */
export function quantileLinear(values: readonly number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0]!;
  const pos = q * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (pos - lo) * (sorted[hi]! - sorted[lo]!);
}

/**
 * Computes ordered-pair false-alarm rate:
 * over all ordered pairs (i != j) with m_i !== 0, fraction where
 *   |m_j - m_i| / |m_i| > threshold
 * and (when `absFloor` is provided)
 *   |m_j - m_i| > absFloor.
 * Pairs with m_i === 0 are excluded from the denominator to avoid division by zero.
 */
export function computeFalseAlarmRates(
  values: readonly number[],
  thresholds: readonly number[] = FALSE_ALARM_THRESHOLDS,
  absFloor?: number
): Record<string, FalseAlarmCell> {
  const out: Record<string, FalseAlarmCell> = {};
  for (const t of thresholds) {
    const key = `${Math.round(t * 100)}%`;
    let pairs = 0;
    let alarms = 0;
    for (let i = 0; i < values.length; i += 1) {
      const mi = values[i]!;
      if (mi === 0) continue;
      for (let j = 0; j < values.length; j += 1) {
        if (i === j) continue;
        const mj = values[j]!;
        const absDiff = Math.abs(mj - mi);
        pairs += 1;
        const relTriggered = absDiff / Math.abs(mi) > t;
        const absTriggered = absFloor === undefined || absDiff > absFloor;
        if (relTriggered && absTriggered) {
          alarms += 1;
        }
      }
    }
    out[key] = {
      alarms,
      pairs,
      rate: pairs === 0 ? null : Number((alarms / pairs).toFixed(4)),
    };
  }
  return out;
}

/**
 * Computes cross-job false-alarm rates over ALL ordered cross-job pairs:
 * (base from A, PR from B) and (base from B, PR from A), excluding zero baselines.
 */
export function computeCrossJobFalseAlarmRates(
  valuesA: readonly number[],
  valuesB: readonly number[],
  thresholds: readonly number[] = FALSE_ALARM_THRESHOLDS,
  absFloor?: number
): Record<string, FalseAlarmCell> {
  const out: Record<string, FalseAlarmCell> = {};
  for (const t of thresholds) {
    const key = `${Math.round(t * 100)}%`;
    let pairs = 0;
    let alarms = 0;
    const evalDir = (bases: readonly number[], prs: readonly number[]) => {
      for (const base of bases) {
        if (base === 0) continue;
        for (const pr of prs) {
          const absDiff = Math.abs(pr - base);
          pairs += 1;
          const relTriggered = absDiff / Math.abs(base) > t;
          const absTriggered = absFloor === undefined || absDiff > absFloor;
          if (relTriggered && absTriggered) {
            alarms += 1;
          }
        }
      }
    };
    evalDir(valuesA, valuesB);
    evalDir(valuesB, valuesA);
    out[key] = {
      alarms,
      pairs,
      rate: pairs === 0 ? null : Number((alarms / pairs).toFixed(4)),
    };
  }
  return out;
}

/**
 * Extracts job-level CPU model(s) and median interleaved probe baselineMs across all runs.
 */
export function buildJobMetadata(
  loaded: ReadonlyArray<{ condition: string; runs: readonly FlakeRunRecord[] }>
): FlakeJobMetadata {
  const modelSet = new Set<string>();
  const baselineSamplesMs: number[] = [];

  for (const { runs } of loaded) {
    for (const run of runs) {
      const model = run.results?.environment?.host?.cpuModel?.trim();
      if (model) {
        modelSet.add(model);
      }
      for (const pass of run.results?.passes ?? []) {
        const b = pass.cpuThrottle.baselineMs;
        if (typeof b === "number" && Number.isFinite(b) && b > 0) {
          baselineSamplesMs.push(round4(b));
        }
      }
    }
  }

  const cpuModels = [...modelSet].sort();
  const med = quantileLinear(baselineSamplesMs, 0.5);
  return {
    cpuModels,
    cpuModel: cpuModels.length > 0 ? cpuModels.join("; ") : null,
    medianBaselineMs: med === null ? null : round4(med),
    baselineSamplesMs,
  };
}

function getMetricMedian(
  results: NonNullable<FlakeRunRecord["results"]>,
  metric: FlakeMetricKey
): number | null {
  if (metric === "clickToPaintMs.search") {
    return results.metrics.clickToPaintMs["search"]?.median ?? null;
  }
  if (metric === "clickToPaintMs.add-to-cart") {
    return results.metrics.clickToPaintMs["add-to-cart"]?.median ?? null;
  }
  return results.metrics[metric].median;
}

function round4(n: number): number {
  return Number(n.toFixed(4));
}

export function analyzeConditionRuns(
  condition: string,
  runs: readonly FlakeRunRecord[],
  thresholds: readonly number[] = FALSE_ALARM_THRESHOLDS
): FlakeConditionAnalysis {
  const totalRuns = runs.length;
  let runsWithResults = 0;
  let nonzeroExitRuns = 0;
  let insufficientValidPassRuns = 0;
  let totalAttempts = 0;
  let invalidThrottleAttempts = 0;

  for (const run of runs) {
    if (run.exitCode !== null && run.exitCode !== 0) {
      nonzeroExitRuns += 1;
    }
    if (!run.results) continue;
    runsWithResults += 1;
    if (run.results.insufficientValidPasses) {
      insufficientValidPassRuns += 1;
    }
    for (const p of run.results.passes) {
      totalAttempts += 1;
      if (!p.cpuThrottle.cpuThrottleVerified) {
        invalidThrottleAttempts += 1;
      }
    }
  }

  const metrics: FlakeMetricStats[] = FLAKE_METRICS.map((metric) => {
    const values: number[] = [];
    for (const run of runs) {
      if (!run.results) continue;
      const val = getMetricMedian(run.results, metric);
      if (val !== null && Number.isFinite(val)) {
        values.push(val);
      }
    }

    const absFloor = METRIC_ABS_FLOORS[metric];
    const n = values.length;
    const validRunRate = totalRuns === 0 ? 0 : round4(n / totalRuns);
    if (n === 0) {
      return {
        metric,
        absFloor,
        totalRuns,
        n,
        validRunRate,
        mean: null,
        median: null,
        stdev: null,
        cv: null,
        min: null,
        max: null,
        relRangeP90P10: null,
        values,
        falseAlarmRates: computeFalseAlarmRates(values, thresholds),
        combinedFalseAlarmRates: computeFalseAlarmRates(values, thresholds, absFloor),
      };
    }

    const mean = values.reduce((sum, x) => sum + x, 0) / n;
    const median = quantileLinear(values, 0.5)!;
    const variance = values.reduce((sum, x) => sum + (x - mean) ** 2, 0) / n;
    const stdev = Math.sqrt(variance);
    const cv = mean === 0 ? null : round4(stdev / Math.abs(mean));
    const min = Math.min(...values);
    const max = Math.max(...values);
    const p10 = quantileLinear(values, 0.1)!;
    const p90 = quantileLinear(values, 0.9)!;
    const relRangeP90P10 = median === 0 ? null : round4((p90 - p10) / Math.abs(median));

    return {
      metric,
      absFloor,
      totalRuns,
      n,
      validRunRate,
      mean: round4(mean),
      median: round4(median),
      stdev: round4(stdev),
      cv,
      min: round4(min),
      max: round4(max),
      relRangeP90P10,
      values,
      falseAlarmRates: computeFalseAlarmRates(values, thresholds),
      combinedFalseAlarmRates: computeFalseAlarmRates(values, thresholds, absFloor),
    };
  });

  return {
    condition,
    totalRuns,
    runsWithResults,
    nonzeroExitRuns,
    insufficientValidPassRuns,
    totalAttempts,
    invalidThrottleAttempts,
    invalidThrottleShare:
      totalAttempts === 0 ? null : round4(invalidThrottleAttempts / totalAttempts),
    meanAttemptsPerRun:
      runsWithResults === 0 ? null : round4(totalAttempts / runsWithResults),
    metrics,
  };
}

export function loadConditionRunsFromDir(
  baseDir: string,
  conditions?: readonly string[]
): Array<{ condition: string; runs: FlakeRunRecord[] }> {
  const names =
    conditions ??
    readdirSync(baseDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();

  return names.map((condition) => {
    const condDir = join(baseDir, condition);
    if (!existsSync(condDir)) {
      return { condition, runs: [] };
    }
    const runDirs = readdirSync(condDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith("run-"))
      .map((d) => d.name)
      .sort();

    const runs: FlakeRunRecord[] = runDirs.map((runId) => {
      const exitPath = join(condDir, runId, "exit-code.txt");
      const resultsPath = join(condDir, runId, "results.json");
      let exitCode: number | null = null;
      if (existsSync(exitPath)) {
        const parsed = Number.parseInt(readFileSync(exitPath, "utf8").trim(), 10);
        exitCode = Number.isFinite(parsed) ? parsed : null;
      }
      let results: FlakeRunRecord["results"] = null;
      if (existsSync(resultsPath)) {
        results = JSON.parse(
          readFileSync(resultsPath, "utf8")
        ) as FlakeRunRecord["results"];
      }
      return { runId, exitCode, results };
    });

    return { condition, runs };
  });
}

function fmt(val: number | null, digits: number = 2): string {
  return val === null ? "n/a" : val.toFixed(digits);
}

function fmtPct(val: number | null): string {
  return val === null ? "n/a" : `${(val * 100).toFixed(1)}%`;
}

export function formatFlakeMarkdown(report: FlakeAnalysisReport): string {
  const lines: string[] = [];
  lines.push("# VitalTest Flakiness Study Report");
  lines.push("");
  lines.push(`Generated: \`${report.generatedAt}\``);
  lines.push(
    `Job CPU: \`${report.job.cpuModel ?? "unknown"}\` | Median probe baseline: \`${report.job.medianBaselineMs === null ? "n/a" : `${report.job.medianBaselineMs.toFixed(2)} ms`}\` (${report.job.baselineSamplesMs.length} sample(s))`
  );
  lines.push("");
  lines.push("## CPU Throttle Verification Cost & Run Health");
  lines.push("");
  lines.push(
    "| Condition | Runs | Results | Non-zero exit | Insufficient valid | Total attempts | Invalid throttle attempts | Invalid share | Mean attempts/run |"
  );
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const c of report.conditions) {
    lines.push(
      `| \`${c.condition}\` | ${c.totalRuns} | ${c.runsWithResults} | ${c.nonzeroExitRuns} | ${c.insufficientValidPassRuns} | ${c.totalAttempts} | ${c.invalidThrottleAttempts} | ${fmtPct(c.invalidThrottleShare)} | ${fmt(c.meanAttemptsPerRun)} |`
    );
  }

  for (const c of report.conditions) {
    lines.push("");
    lines.push(`## Condition: \`${c.condition}\``);
    lines.push("");
    lines.push(
      "| Metric | n / total | Valid rate | Mean | Median | Stdev | CV | Min | Max | (P90-P10)/Med |"
    );
    lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const m of c.metrics) {
      lines.push(
        `| \`${m.metric}\` | ${m.n}/${m.totalRuns} | ${fmtPct(m.validRunRate)} | ${fmt(m.mean)} | ${fmt(m.median)} | ${fmt(m.stdev)} | ${fmt(m.cv, 3)} | ${fmt(m.min)} | ${fmt(m.max)} | ${fmt(m.relRangeP90P10, 3)} |`
      );
    }
    lines.push("");
    lines.push(
      `**Ordered-pair false-alarm rate** (\`|m_j - m_i| / m_i > threshold\`, pairs with \`m_i == 0\` excluded):`
    );
    lines.push("");
    const thHeaders = report.thresholds.map((t) => `> ${Math.round(t * 100)}%`);
    lines.push(`| Metric | Pairs | ${thHeaders.join(" | ")} |`);
    lines.push(`|---|---:|${thHeaders.map(() => "---:").join("|")}|`);
    for (const m of c.metrics) {
      const sampleKey = `${Math.round(report.thresholds[0]! * 100)}%`;
      const pairCount = m.falseAlarmRates[sampleKey]?.pairs ?? 0;
      const cells = report.thresholds.map((t) => {
        const key = `${Math.round(t * 100)}%`;
        return fmtPct(m.falseAlarmRates[key]?.rate ?? null);
      });
      lines.push(`| \`${m.metric}\` | ${pairCount} | ${cells.join(" | ")} |`);
    }
    lines.push("");
    lines.push(
      `**Combined ordered-pair false-alarm rate** (\`|m_j - m_i| / m_i > threshold AND |m_j - m_i| > floor\`, floors reused from \`UNSTABLE_MIN_SPREAD_*\`):`
    );
    lines.push("");
    lines.push(`| Metric | Floor | Pairs | ${thHeaders.join(" | ")} |`);
    lines.push(`|---|---:|---:|${thHeaders.map(() => "---:").join("|")}|`);
    for (const m of c.metrics) {
      const sampleKey = `${Math.round(report.thresholds[0]! * 100)}%`;
      const pairCount = m.combinedFalseAlarmRates[sampleKey]?.pairs ?? 0;
      const cells = report.thresholds.map((t) => {
        const key = `${Math.round(t * 100)}%`;
        return fmtPct(m.combinedFalseAlarmRates[key]?.rate ?? null);
      });
      lines.push(
        `| \`${m.metric}\` | ${m.absFloor} | ${pairCount} | ${cells.join(" | ")} |`
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

export interface CrossJobMetricComparison {
  metric: FlakeMetricKey;
  absFloor: number;
  withinA: Record<string, FalseAlarmCell>;
  withinB: Record<string, FalseAlarmCell>;
  crossRelative: Record<string, FalseAlarmCell>;
  withinACombined: Record<string, FalseAlarmCell>;
  withinBCombined: Record<string, FalseAlarmCell>;
  crossCombined: Record<string, FalseAlarmCell>;
}

export interface FlakeComparisonReport {
  labelA: string;
  labelB: string;
  jobA: FlakeJobMetadata;
  jobB: FlakeJobMetadata;
  thresholds: number[];
  conditions: Array<{
    condition: string;
    metrics: CrossJobMetricComparison[];
  }>;
}

/**
 * Pure cross-job comparison between two flake analysis.json reports.
 * Compares within-job ordered-pair rates against all cross-job pairs (A->B and B->A).
 */
export function compareFlakeReports(
  reportA: FlakeAnalysisReport,
  reportB: FlakeAnalysisReport,
  labelA: string = "job-A",
  labelB: string = "job-B"
): FlakeComparisonReport {
  const thresholds = reportA.thresholds;
  const mapB = new Map(reportB.conditions.map((c) => [c.condition, c]));
  const conditions: FlakeComparisonReport["conditions"] = [];

  for (const condA of reportA.conditions) {
    const condB = mapB.get(condA.condition);
    if (!condB) continue;
    const metricsB = new Map(condB.metrics.map((m) => [m.metric, m]));
    const metrics: CrossJobMetricComparison[] = [];

    for (const mA of condA.metrics) {
      const mB = metricsB.get(mA.metric);
      if (!mB) continue;
      const floor = METRIC_ABS_FLOORS[mA.metric];
      metrics.push({
        metric: mA.metric,
        absFloor: floor,
        withinA: computeFalseAlarmRates(mA.values, thresholds),
        withinB: computeFalseAlarmRates(mB.values, thresholds),
        crossRelative: computeCrossJobFalseAlarmRates(mA.values, mB.values, thresholds),
        withinACombined: computeFalseAlarmRates(mA.values, thresholds, floor),
        withinBCombined: computeFalseAlarmRates(mB.values, thresholds, floor),
        crossCombined: computeCrossJobFalseAlarmRates(
          mA.values,
          mB.values,
          thresholds,
          floor
        ),
      });
    }

    conditions.push({ condition: condA.condition, metrics });
  }

  return {
    labelA,
    labelB,
    jobA: reportA.job,
    jobB: reportB.job,
    thresholds,
    conditions,
  };
}

export function formatFlakeComparisonMarkdown(
  comparison: FlakeComparisonReport
): string {
  const lines: string[] = [];
  lines.push("# Cross-Job Flake Comparison");
  lines.push("");
  lines.push(
    `- **${comparison.labelA}:** CPU \`${comparison.jobA.cpuModel ?? "unknown"}\`, median baseline \`${comparison.jobA.medianBaselineMs === null ? "n/a" : `${comparison.jobA.medianBaselineMs.toFixed(2)} ms`}\``
  );
  lines.push(
    `- **${comparison.labelB}:** CPU \`${comparison.jobB.cpuModel ?? "unknown"}\`, median baseline \`${comparison.jobB.medianBaselineMs === null ? "n/a" : `${comparison.jobB.medianBaselineMs.toFixed(2)} ms`}\``
  );

  for (const cond of comparison.conditions) {
    lines.push("");
    lines.push(`## Condition: \`${cond.condition}\``);
    for (const mode of [
      { title: "Relative-only (`|m_j - m_i| / m_i > threshold`)", combined: false },
      { title: "Combined (`relative > threshold AND |m_j - m_i| > floor`)", combined: true },
    ] as const) {
      lines.push("");
      lines.push(`### ${mode.title}`);
      lines.push("");
      for (const t of comparison.thresholds) {
        const key = `${Math.round(t * 100)}%`;
        lines.push(`**Threshold > ${key}:**`);
        lines.push("");
        lines.push(
          `| Metric | Floor | Within ${comparison.labelA} | Within ${comparison.labelB} | Cross-job (A↔B) |`
        );
        lines.push("|---|---:|---:|---:|---:|");
        for (const m of cond.metrics) {
          const wA = mode.combined ? m.withinACombined[key] : m.withinA[key];
          const wB = mode.combined ? m.withinBCombined[key] : m.withinB[key];
          const cr = mode.combined ? m.crossCombined[key] : m.crossRelative[key];
          lines.push(
            `| \`${m.metric}\` | ${mode.combined ? m.absFloor : "-"} | ${fmtPct(wA?.rate ?? null)} (${wA?.alarms ?? 0}/${wA?.pairs ?? 0}) | ${fmtPct(wB?.rate ?? null)} (${wB?.alarms ?? 0}/${wB?.pairs ?? 0}) | ${fmtPct(cr?.rate ?? null)} (${cr?.alarms ?? 0}/${cr?.pairs ?? 0}) |`
          );
        }
        lines.push("");
      }
    }
  }
  return lines.join("\n");
}
