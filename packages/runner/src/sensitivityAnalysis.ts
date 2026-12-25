import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FALSE_ALARM_THRESHOLDS,
  FLAKE_METRICS,
  METRIC_ABS_FLOORS,
  quantileLinear,
  type FalseAlarmCell,
  type FlakeMetricKey,
  type FlakeRunRecord,
} from "./flakeAnalysis.js";

export const SENSITIVITY_CONDITIONS = [
  "c1-rate-latency",
  "c4-loss-1",
] as const;

export const SENSITIVITY_VARIANTS = ["payload", "task", "click"] as const;

export interface SensitivityMetricResult {
  metric: FlakeMetricKey;
  absFloor: number;
  baseN: number;
  variantN: number;
  baseMedian: number | null;
  variantMedian: number | null;
  medianAbsIncrease: number | null;
  medianPctIncrease: number | null;
  detectionRates: Record<string, FalseAlarmCell>;
  baseFalseAlarmRates: Record<string, FalseAlarmCell>;
}

export interface SensitivityVariantResult {
  variant: string;
  totalRuns: number;
  nonzeroExitRuns: number;
  insufficientValidPassRuns: number;
  metrics: SensitivityMetricResult[];
}

export interface SensitivityConditionResult {
  condition: string;
  baseTotalRuns: number;
  baseNonzeroExitRuns: number;
  baseInsufficientValidPassRuns: number;
  variants: SensitivityVariantResult[];
}

export interface SensitivityReport {
  generatedAt: string;
  thresholds: number[];
  conditions: SensitivityConditionResult[];
}

/**
 * One-sided increase detection rate over all ordered (base, regressed) pairs:
 * counts ONLY increases where `(reg - base) > absFloor AND (reg - base) / base > threshold`.
 * Pairs with `base <= 0` are excluded from the denominator to avoid division by zero.
 */
export function computeIncreaseDetectionRates(
  baseValues: readonly number[],
  regressedValues: readonly number[],
  absFloor: number,
  thresholds: readonly number[] = FALSE_ALARM_THRESHOLDS
): Record<string, FalseAlarmCell> {
  const out: Record<string, FalseAlarmCell> = {};
  for (const t of thresholds) {
    const key = `${Math.round(t * 100)}%`;
    let pairs = 0;
    let detections = 0;
    for (const base of baseValues) {
      if (base <= 0) continue;
      for (const reg of regressedValues) {
        pairs += 1;
        const inc = reg - base;
        if (inc > absFloor && inc / base > t) {
          detections += 1;
        }
      }
    }
    out[key] = {
      alarms: detections,
      pairs,
      rate: pairs === 0 ? null : Number((detections / pairs).toFixed(4)),
    };
  }
  return out;
}

/**
 * One-sided increase-only false-alarm rate (base vs base, i != j):
 * counts ONLY increases where `(base_j - base_i) > absFloor AND (base_j - base_i) / base_i > threshold`.
 */
export function computeBaseIncreaseFalseAlarmRates(
  baseValues: readonly number[],
  absFloor: number,
  thresholds: readonly number[] = FALSE_ALARM_THRESHOLDS
): Record<string, FalseAlarmCell> {
  const out: Record<string, FalseAlarmCell> = {};
  for (const t of thresholds) {
    const key = `${Math.round(t * 100)}%`;
    let pairs = 0;
    let alarms = 0;
    for (let i = 0; i < baseValues.length; i += 1) {
      const bi = baseValues[i]!;
      if (bi <= 0) continue;
      for (let j = 0; j < baseValues.length; j += 1) {
        if (i === j) continue;
        const bj = baseValues[j]!;
        pairs += 1;
        const inc = bj - bi;
        if (inc > absFloor && inc / bi > t) {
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

function extractValues(
  runs: readonly FlakeRunRecord[],
  metric: FlakeMetricKey
): number[] {
  const vals: number[] = [];
  for (const run of runs) {
    if (!run.results) continue;
    const v = getMetricMedian(run.results, metric);
    if (v !== null && Number.isFinite(v)) {
      vals.push(v);
    }
  }
  return vals;
}

function countHealth(runs: readonly FlakeRunRecord[]) {
  return {
    totalRuns: runs.length,
    nonzeroExitRuns: runs.filter((r) => r.exitCode !== null && r.exitCode !== 0).length,
    insufficientValidPassRuns: runs.filter((r) => r.results?.insufficientValidPasses).length,
  };
}

export function analyzeSensitivityCondition(
  condition: string,
  baseRuns: readonly FlakeRunRecord[],
  variantRunsMap: Record<string, readonly FlakeRunRecord[]>,
  thresholds: readonly number[] = FALSE_ALARM_THRESHOLDS
): SensitivityConditionResult {
  const baseHealth = countHealth(baseRuns);
  const variants: SensitivityVariantResult[] = Object.entries(variantRunsMap).map(
    ([variant, vRuns]) => {
      const vHealth = countHealth(vRuns);
      const metrics: SensitivityMetricResult[] = FLAKE_METRICS.map((metric) => {
        const floor = METRIC_ABS_FLOORS[metric];
        const baseVals = extractValues(baseRuns, metric);
        const regVals = extractValues(vRuns, metric);
        const baseMedian = quantileLinear(baseVals, 0.5);
        const variantMedian = quantileLinear(regVals, 0.5);
        const medianAbsIncrease =
          baseMedian !== null && variantMedian !== null
            ? Number((variantMedian - baseMedian).toFixed(4))
            : null;
        const medianPctIncrease =
          baseMedian !== null && variantMedian !== null && baseMedian !== 0
            ? Number((((variantMedian - baseMedian) / baseMedian) * 100).toFixed(2))
            : null;

        return {
          metric,
          absFloor: floor,
          baseN: baseVals.length,
          variantN: regVals.length,
          baseMedian: baseMedian === null ? null : Number(baseMedian.toFixed(4)),
          variantMedian: variantMedian === null ? null : Number(variantMedian.toFixed(4)),
          medianAbsIncrease,
          medianPctIncrease,
          detectionRates: computeIncreaseDetectionRates(
            baseVals,
            regVals,
            floor,
            thresholds
          ),
          baseFalseAlarmRates: computeBaseIncreaseFalseAlarmRates(
            baseVals,
            floor,
            thresholds
          ),
        };
      });

      return {
        variant,
        totalRuns: vHealth.totalRuns,
        nonzeroExitRuns: vHealth.nonzeroExitRuns,
        insufficientValidPassRuns: vHealth.insufficientValidPassRuns,
        metrics,
      };
    }
  );

  return {
    condition,
    baseTotalRuns: baseHealth.totalRuns,
    baseNonzeroExitRuns: baseHealth.nonzeroExitRuns,
    baseInsufficientValidPassRuns: baseHealth.insufficientValidPassRuns,
    variants,
  };
}

function readRunsDir(dir: string): FlakeRunRecord[] {
  if (!existsSync(dir)) return [];
  const runDirs = readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith("run-"))
    .map((d) => d.name)
    .sort();
  return runDirs.map((runId) => {
    const exitPath = join(dir, runId, "exit-code.txt");
    const resultsPath = join(dir, runId, "results.json");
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
}

export function loadSensitivityFromDir(
  baseDir: string,
  conditions: readonly string[] = SENSITIVITY_CONDITIONS,
  variants: readonly string[] = SENSITIVITY_VARIANTS
): Array<{
  condition: string;
  baseRuns: FlakeRunRecord[];
  variantRuns: Record<string, FlakeRunRecord[]>;
}> {
  return conditions.map((condition) => {
    const baseRuns = readRunsDir(join(baseDir, condition, "base"));
    const variantRuns: Record<string, FlakeRunRecord[]> = {};
    for (const v of variants) {
      variantRuns[v] = readRunsDir(join(baseDir, condition, v));
    }
    return { condition, baseRuns, variantRuns };
  });
}

function fmt(val: number | null, digits: number = 2): string {
  return val === null ? "n/a" : val.toFixed(digits);
}

function fmtPct(val: number | null): string {
  return val === null ? "n/a" : `${(val * 100).toFixed(1)}%`;
}

export function formatSensitivityMarkdown(report: SensitivityReport): string {
  const lines: string[] = [];
  lines.push("# VitalTest Sensitivity (Detection) Study Report");
  lines.push("");
  lines.push(`Generated: \`${report.generatedAt}\``);
  lines.push(
    "One-sided increase rule: `(regressed - base) > floor AND (regressed - base) / base > threshold` (floors reused from `UNSTABLE_MIN_SPREAD_*`)."
  );

  for (const cond of report.conditions) {
    lines.push("");
    lines.push(`## Condition: \`${cond.condition}\``);
    lines.push(
      `Base runs: ${cond.baseTotalRuns} (non-zero exit: ${cond.baseNonzeroExitRuns}, insufficient valid: ${cond.baseInsufficientValidPassRuns})`
    );

    for (const v of cond.variants) {
      lines.push("");
      lines.push(
        `### Variant: \`${v.variant}\` (runs: ${v.totalRuns}, non-zero exit: ${v.nonzeroExitRuns}, insufficient valid: ${v.insufficientValidPassRuns})`
      );
      lines.push("");
      const thCols = report.thresholds.map((t) => {
        const k = `${Math.round(t * 100)}%`;
        return `Det >${k} / FA >${k}`;
      });
      lines.push(
        `| Metric | Floor | n (B/V) | Base med | Var med | Δ med (abs) | Δ med (%) | ${thCols.join(" | ")} |`
      );
      lines.push(
        `|---|---:|---:|---:|---:|---:|---:|${thCols.map(() => "---:").join("|")}|`
      );
      for (const m of v.metrics) {
        const cells = report.thresholds.map((t) => {
          const k = `${Math.round(t * 100)}%`;
          return `${fmtPct(m.detectionRates[k]?.rate ?? null)} / ${fmtPct(m.baseFalseAlarmRates[k]?.rate ?? null)}`;
        });
        const pctStr =
          m.medianPctIncrease === null
            ? "n/a"
            : `${m.medianPctIncrease >= 0 ? "+" : ""}${m.medianPctIncrease.toFixed(1)}%`;
        const absStr =
          m.medianAbsIncrease === null
            ? "n/a"
            : `${m.medianAbsIncrease >= 0 ? "+" : ""}${m.medianAbsIncrease.toFixed(2)}`;
        lines.push(
          `| \`${m.metric}\` | ${m.absFloor} | ${m.baseN}/${m.variantN} | ${fmt(m.baseMedian)} | ${fmt(m.variantMedian)} | ${absStr} | ${pctStr} | ${cells.join(" | ")} |`
        );
      }
    }
  }
  lines.push("");
  return lines.join("\n");
}
