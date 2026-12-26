import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  buildCompareMetricRow,
  computeOverallVerdict,
  type CompareSide,
} from "../packages/runner/src/compareCore.js";
import type {
  LossRegime,
  MetricVerdict,
  OverallVerdict,
} from "../packages/runner/src/compare.schema.js";
import { INTENDED_METRIC_BY_VARIANT } from "../packages/runner/src/compareSummary.js";
import { mannWhitneyU } from "../packages/runner/src/separation.js";

interface StoredPass {
  side: CompareSide;
  round: "initial" | "confirm";
  valid: boolean;
  oomSuspected?: boolean;
  error?: string | null;
  lcpMs: number | null;
  fcpMs: number | null;
  tbtMs: number | null;
  longTaskCount?: number;
  longTaskTotalMs?: number | null;
  totalTransferredKb: number | null;
  jsHeapPeakMb: number | null;
  clickToPaintMs?: Record<string, number | null>;
  transferVerified?: boolean;
  cpuThrottle: { cpuThrottleVerified: boolean };
}

interface StoredMetric {
  metric: string;
  tier: "verdict" | "cpu-gated" | "informational";
  floor: number;
  relativeThreshold: number;
  regimePolicy?: "verdict" | "confirmRequired" | "noVerdict" | "informational";
  firstRoundVerdict: MetricVerdict;
  finalVerdict: MetricVerdict;
}

interface StoredCompare {
  lossRegime: LossRegime;
  confirmOnFlagTriggered: boolean;
  overallVerdict: OverallVerdict;
  base: {
    requiredPairs: number;
    insufficientValidPasses: boolean;
  };
  head: {
    requiredPairs: number;
    insufficientValidPasses: boolean;
  };
  ruleParameters?: {
    confirmExtraPairs?: number;
  };
  metrics: StoredMetric[];
  passes: StoredPass[];
}

function findCompareFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...findCompareFiles(full));
    } else if (name === "compare.json") {
      out.push(full);
    }
  }
  return out.sort();
}

function getPassMetricValue(pass: StoredPass, metric: string): number | null {
  switch (metric) {
    case "lcpMs":
      return pass.lcpMs;
    case "fcpMs":
      return pass.fcpMs;
    case "tbtMs":
      return pass.tbtMs;
    case "longTaskCount":
      return pass.longTaskCount ?? null;
    case "longTaskTotalMs":
      return pass.longTaskTotalMs ?? null;
    case "totalTransferredKb":
      return pass.totalTransferredKb;
    case "jsHeapPeakMb":
      return pass.jsHeapPeakMb;
    default:
      if (metric.startsWith("clickToPaintMs.")) {
        const label = metric.slice("clickToPaintMs.".length);
        return pass.clickToPaintMs?.[label] ?? null;
      }
      return null;
  }
}

function isCountedValid(p: StoredPass): boolean {
  return (
    p.valid &&
    !p.oomSuspected &&
    (p.error === null || p.error === undefined) &&
    p.cpuThrottle.cpuThrottleVerified
  );
}

function detectMode(dirPath: string, files: string[]): "aa" | "ab" | "realpage" {
  const norm = dirPath.toLowerCase();
  if (norm.includes("realpage")) return "realpage";
  if (norm.includes("ab") || files.some((f) => /\/(payload|task|click)/.test(f))) {
    return "ab";
  }
  return "aa";
}

function isFinalVerdict(v: MetricVerdict): boolean {
  return v === "REGRESSION" || v === "IMPROVEMENT";
}

function isUnconfirmed(v: MetricVerdict): boolean {
  return v === "UNCONFIRMED (noise)" || v === "UNCONFIRMED (within noise)";
}

interface ReplayEntry {
  file: string;
  condition: string;
  variant: string | null;
  confirmTriggered: boolean;
  recordedOverall: OverallVerdict;
  oldMetrics: Array<{ metric: string; first: MetricVerdict; final: MetricVerdict }>;
  new05Metrics: Array<{
    metric: string;
    first: MetricVerdict;
    final: MetricVerdict;
    pValue: number | null;
  }>;
  new01Metrics: Array<{
    metric: string;
    first: MetricVerdict;
    final: MetricVerdict;
    pValue: number | null;
  }>;
  oldOverall: OverallVerdict;
  new05Overall: OverallVerdict;
  new01Overall: OverallVerdict;
}

function parseMetaFromRelPath(relPath: string, mode: "aa" | "ab" | "realpage") {
  const parts = relPath.split("/").filter(Boolean);
  // e.g. realpage-aa-out/rep-01/compare.json
  // e.g. aa-test-out/c1-rate-latency/rep-01/compare.json
  // e.g. ab-test-out/c1-rate-latency/payload-100k/rep-01/compare.json
  if (mode === "realpage") {
    return { condition: "realpage", variant: null };
  }
  const repIdx = parts.findIndex((p) => p.startsWith("rep-"));
  if (mode === "ab" && repIdx >= 2) {
    return { condition: parts[repIdx - 2]!, variant: parts[repIdx - 1]! };
  }
  if (repIdx >= 1) {
    return { condition: parts[repIdx - 1]!, variant: null };
  }
  return { condition: "unknown", variant: null };
}

function fmtPct(num: number, denom: number): string {
  if (denom === 0) return "n/a";
  return `${num}/${denom} (${((num / denom) * 100).toFixed(1)}%)`;
}

function replayOne(
  file: string,
  rootDir: string,
  mode: "aa" | "ab" | "realpage"
): { entry?: ReplayEntry; skippedReason?: string; mismatches: string[] } {
  let raw: StoredCompare;
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as StoredCompare;
  } catch (err) {
    return {
      skippedReason: `unreadable JSON: ${err instanceof Error ? err.message : String(err)}`,
      mismatches: [],
    };
  }

  if (!Array.isArray(raw.passes) || !Array.isArray(raw.metrics)) {
    return { skippedReason: "missing passes[] or metrics[]", mismatches: [] };
  }

  const rel = relative(rootDir, file);
  const { condition, variant } = parseMetaFromRelPath(rel, mode);
  const confirmTriggered = Boolean(raw.confirmOnFlagTriggered);
  const extraPairs = raw.ruleParameters?.confirmExtraPairs ?? 3;
  const initialRequired = confirmTriggered
    ? Math.max(1, raw.base.requiredPairs - extraPairs)
    : raw.base.requiredPairs;

  const initialBaseValid = raw.passes.filter(
    (p) => p.round === "initial" && p.side === "base" && isCountedValid(p)
  );
  const initialHeadValid = raw.passes.filter(
    (p) => p.round === "initial" && p.side === "head" && isCountedValid(p)
  );
  const combBaseValid = raw.passes.filter(
    (p) => p.side === "base" && isCountedValid(p)
  );
  const combHeadValid = raw.passes.filter(
    (p) => p.side === "head" && isCountedValid(p)
  );

  const initialBaseInsuff = initialBaseValid.length < initialRequired;
  const initialHeadInsuff = initialHeadValid.length < initialRequired;
  const combBaseInsuff = combBaseValid.length < raw.base.requiredPairs;
  const combHeadInsuff = combHeadValid.length < raw.head.requiredPairs;
  const initialCpuOk =
    initialBaseValid.length + initialHeadValid.length > 0 &&
    [...initialBaseValid, ...initialHeadValid].every(
      (p) => p.cpuThrottle.cpuThrottleVerified
    );
  const combCpuOk =
    combBaseValid.length + combHeadValid.length > 0 &&
    [...combBaseValid, ...combHeadValid].every(
      (p) => p.cpuThrottle.cpuThrottleVerified
    );
  const initialTransferOk =
    initialBaseValid.length + initialHeadValid.length > 0 &&
    [...initialBaseValid, ...initialHeadValid].every(
      (p) => p.transferVerified !== false
    );
  const combTransferOk =
    combBaseValid.length + combHeadValid.length > 0 &&
    [...combBaseValid, ...combHeadValid].every(
      (p) => p.transferVerified !== false
    );

  const mismatches: string[] = [];
  const oldMetrics: Array<{ metric: string; first: MetricVerdict; final: MetricVerdict }> = [];
  const new05Metrics: Array<{ metric: string; first: MetricVerdict; final: MetricVerdict; pValue: number | null }> = [];
  const new01Metrics: Array<{ metric: string; first: MetricVerdict; final: MetricVerdict; pValue: number | null }> = [];

  for (const sm of raw.metrics) {
    const baseInitVals = initialBaseValid.map((p) => getPassMetricValue(p, sm.metric));
    const headInitVals = initialHeadValid.map((p) => getPassMetricValue(p, sm.metric));
    const baseCombVals = combBaseValid.map((p) => getPassMetricValue(p, sm.metric));
    const headCombVals = combHeadValid.map((p) => getPassMetricValue(p, sm.metric));

    // OLD rule: exact reproduction without separation gate (alpha = 1.0 effectively disables p < alpha).
    const oldRow = buildCompareMetricRow({
      metric: sm.metric,
      baseValues: baseInitVals,
      headValues: headInitVals,
      lossRegime: raw.lossRegime,
      baseInsufficient: initialBaseInsuff,
      headInsufficient: initialHeadInsuff,
      allCpuThrottleVerified: initialCpuOk,
      allTransferVerified: initialTransferOk,
      relativeThreshold: sm.relativeThreshold,
      floor: sm.floor,
      regimePolicy: sm.regimePolicy,
      separationAlpha: 1.0,
      combinedBaseValues: confirmTriggered ? baseCombVals : undefined,
      combinedHeadValues: confirmTriggered ? headCombVals : undefined,
      combinedAllCpuThrottleVerified: confirmTriggered ? combCpuOk : undefined,
      combinedAllTransferVerified: confirmTriggered ? combTransferOk : undefined,
      combinedBaseInsufficient: confirmTriggered ? combBaseInsuff : undefined,
      combinedHeadInsufficient: confirmTriggered ? combHeadInsuff : undefined,
    });
    // separationAlpha=1.0 handles p < 1.0, except p === 1.0 (never happens on actionable diffs,
    // but ensure old rule never triggers "UNCONFIRMED (within noise)").
    const oldFinal =
      oldRow.finalVerdict === "UNCONFIRMED (within noise)"
        ? oldRow.firstRoundVerdict
        : oldRow.finalVerdict;

    if (oldRow.firstRoundVerdict !== sm.firstRoundVerdict) {
      mismatches.push(
        `${rel} [${sm.metric}] firstRound: recorded=${sm.firstRoundVerdict} vs recomputed=${oldRow.firstRoundVerdict}`
      );
    }
    if (oldFinal !== sm.finalVerdict) {
      mismatches.push(
        `${rel} [${sm.metric}] final: recorded=${sm.finalVerdict} vs recomputed=${oldFinal}`
      );
    }

    const row05 = buildCompareMetricRow({
      metric: sm.metric,
      baseValues: baseInitVals,
      headValues: headInitVals,
      lossRegime: raw.lossRegime,
      baseInsufficient: initialBaseInsuff,
      headInsufficient: initialHeadInsuff,
      allCpuThrottleVerified: initialCpuOk,
      allTransferVerified: initialTransferOk,
      relativeThreshold: sm.relativeThreshold,
      floor: sm.floor,
      regimePolicy: sm.regimePolicy,
      separationAlpha: 0.05,
      combinedBaseValues: confirmTriggered ? baseCombVals : undefined,
      combinedHeadValues: confirmTriggered ? headCombVals : undefined,
      combinedAllCpuThrottleVerified: confirmTriggered ? combCpuOk : undefined,
      combinedAllTransferVerified: confirmTriggered ? combTransferOk : undefined,
      combinedBaseInsufficient: confirmTriggered ? combBaseInsuff : undefined,
      combinedHeadInsufficient: confirmTriggered ? combHeadInsuff : undefined,
    });

    const row01 = buildCompareMetricRow({
      metric: sm.metric,
      baseValues: baseInitVals,
      headValues: headInitVals,
      lossRegime: raw.lossRegime,
      baseInsufficient: initialBaseInsuff,
      headInsufficient: initialHeadInsuff,
      allCpuThrottleVerified: initialCpuOk,
      allTransferVerified: initialTransferOk,
      relativeThreshold: sm.relativeThreshold,
      floor: sm.floor,
      regimePolicy: sm.regimePolicy,
      separationAlpha: 0.01,
      combinedBaseValues: confirmTriggered ? baseCombVals : undefined,
      combinedHeadValues: confirmTriggered ? headCombVals : undefined,
      combinedAllCpuThrottleVerified: confirmTriggered ? combCpuOk : undefined,
      combinedAllTransferVerified: confirmTriggered ? combTransferOk : undefined,
      combinedBaseInsufficient: confirmTriggered ? combBaseInsuff : undefined,
      combinedHeadInsufficient: confirmTriggered ? combHeadInsuff : undefined,
    });

    const sepCheck = mannWhitneyU(
      confirmTriggered ? baseCombVals : baseInitVals,
      confirmTriggered ? headCombVals : headInitVals
    );

    oldMetrics.push({ metric: sm.metric, first: oldRow.firstRoundVerdict, final: oldFinal });
    new05Metrics.push({
      metric: sm.metric,
      first: row05.firstRoundVerdict,
      final: row05.finalVerdict,
      pValue: sepCheck.pValue,
    });
    new01Metrics.push({
      metric: sm.metric,
      first: row01.firstRoundVerdict,
      final: row01.finalVerdict,
      pValue: sepCheck.pValue,
    });
  }

  const oldOverall = computeOverallVerdict({
    lossRegime: raw.lossRegime,
    baseInsufficient: combBaseInsuff,
    headInsufficient: combHeadInsuff,
    metrics: oldMetrics.map((m) => ({ finalVerdict: m.final })),
  });
  const new05Overall = computeOverallVerdict({
    lossRegime: raw.lossRegime,
    baseInsufficient: combBaseInsuff,
    headInsufficient: combHeadInsuff,
    metrics: new05Metrics.map((m) => ({ finalVerdict: m.final })),
  });
  const new01Overall = computeOverallVerdict({
    lossRegime: raw.lossRegime,
    baseInsufficient: combBaseInsuff,
    headInsufficient: combHeadInsuff,
    metrics: new01Metrics.map((m) => ({ finalVerdict: m.final })),
  });

  if (oldOverall !== raw.overallVerdict) {
    mismatches.push(
      `${rel} [overallVerdict]: recorded=${raw.overallVerdict} vs recomputed=${oldOverall}`
    );
  }

  return {
    entry: {
      file: rel,
      condition,
      variant,
      confirmTriggered,
      recordedOverall: raw.overallVerdict,
      oldMetrics,
      new05Metrics,
      new01Metrics,
      oldOverall,
      new05Overall,
      new01Overall,
    },
    mismatches,
  };
}

function main() {
  const dirs = process.argv.slice(2);
  if (dirs.length === 0) {
    console.error("Usage: tsx scripts/replay-verdicts.ts <dir...>");
    process.exit(1);
  }

  let totalMismatches = 0;

  for (const dirArg of dirs) {
    const absDir = resolve(dirArg);
    const files = findCompareFiles(absDir);
    const mode = detectMode(dirArg, files);
    const entries: ReplayEntry[] = [];
    const skipped: Array<{ file: string; reason: string }> = [];
    const mismatches: string[] = [];

    for (const file of files) {
      const res = replayOne(file, absDir, mode);
      if (res.skippedReason) {
        skipped.push({ file: relative(absDir, file), reason: res.skippedReason });
      } else if (res.entry) {
        entries.push(res.entry);
      }
      mismatches.push(...res.mismatches);
    }

    console.log(`\n## Replay: ${dirArg} (mode=${mode}, files=${files.length}, replayed=${entries.length}, skipped=${skipped.length})`);
    if (skipped.length > 0) {
      console.log("Skipped:");
      for (const s of skipped) console.log(`  - ${s.file}: ${s.reason}`);
    }

    const flaggedTotal = entries.filter((e) => e.confirmTriggered).length;
    console.log(`Confirm-round coverage: ${flaggedTotal}/${entries.length} comparisons triggered confirm round.`);

    if (mismatches.length > 0) {
      totalMismatches += mismatches.length;
      console.error(`OLD RULE MISMATCHES (${mismatches.length}):`);
      for (const m of mismatches) console.error(`  - ${m}`);
      console.error("STOPPING due to old-rule replay mismatch.");
      process.exit(1);
    }
    console.log(`OLD rule reproduction: EXACT MATCH (${entries.length}/${entries.length} comparisons, 0 mismatches).`);

    if (mode === "aa" || mode === "realpage") {
      const conditions = [...new Set(entries.map((e) => e.condition))].sort();
      for (const cond of conditions) {
        const group = entries.filter((e) => e.condition === cond);
        const n = group.length;
        const cntAny = (pick: (e: ReplayEntry) => Array<{ final: MetricVerdict }>) =>
          group.filter((e) => pick(e).some((m) => isFinalVerdict(m.final))).length;
        const cntUnc = (pick: (e: ReplayEntry) => Array<{ final: MetricVerdict }>) =>
          group.filter((e) => pick(e).some((m) => isUnconfirmed(m.final))).length;

        console.log(`\n### ${cond} (n=${n})`);
        console.log("| Metric | OLD FP rate | NEW (α=0.05) FP rate | NEW (α=0.01) FP rate |");
        console.log("|---|---:|---:|---:|");
        const metricNames = [
          ...new Set(group.flatMap((e) => e.oldMetrics.map((m) => m.metric))),
        ].sort();
        for (const mn of metricNames) {
          const oldC = group.filter((e) =>
            isFinalVerdict(e.oldMetrics.find((m) => m.metric === mn)?.final ?? "UNCHANGED")
          ).length;
          const n05C = group.filter((e) =>
            isFinalVerdict(e.new05Metrics.find((m) => m.metric === mn)?.final ?? "UNCHANGED")
          ).length;
          const n01C = group.filter((e) =>
            isFinalVerdict(e.new01Metrics.find((m) => m.metric === mn)?.final ?? "UNCHANGED")
          ).length;
          if (oldC > 0 || n05C > 0 || n01C > 0) {
            console.log(
              `| \`${mn}\` | ${fmtPct(oldC, n)} | ${fmtPct(n05C, n)} | ${fmtPct(n01C, n)} |`
            );
          }
        }
        console.log(
          `| **OVERALL (any verdict)** | **${fmtPct(cntAny((e) => e.oldMetrics), n)}** | **${fmtPct(cntAny((e) => e.new05Metrics), n)}** | **${fmtPct(cntAny((e) => e.new01Metrics), n)}** |`
        );
        console.log(
          `| Any UNCONFIRMED | ${fmtPct(cntUnc((e) => e.oldMetrics), n)} | ${fmtPct(cntUnc((e) => e.new05Metrics), n)} | ${fmtPct(cntUnc((e) => e.new01Metrics), n)} |`
        );

        if (mode === "realpage") {
          console.log("\nPer-comparison lcpMs p-values (real-page):");
          for (const e of group) {
            const lmOld = e.oldMetrics.find((m) => m.metric === "lcpMs");
            const lm05 = e.new05Metrics.find((m) => m.metric === "lcpMs");
            const lm01 = e.new01Metrics.find((m) => m.metric === "lcpMs");
            if (lmOld && lmOld.first !== "UNCHANGED") {
              console.log(
                `  ${e.file}: confirm=${e.confirmTriggered} p=${lm05?.pValue?.toFixed(4) ?? "n/a"} old=${lmOld.final} new05=${lm05?.final} new01=${lm01?.final}`
              );
            }
          }
        }
      }
    } else {
      const keys = [
        ...new Set(entries.map((e) => `${e.condition}\0${e.variant ?? ""}`)),
      ].sort();
      console.log(
        "\n| Condition | Variant | Intended metric | n | Intended OLD | Intended α=0.05 | Intended α=0.01 | Overall OLD | Overall α=0.05 | Overall α=0.01 |"
      );
      console.log("|---|---|---|---:|---:|---:|---:|---:|---:|---:|");
      for (const k of keys) {
        const [cond, variant] = k.split("\0") as [string, string];
        const group = entries.filter(
          (e) => e.condition === cond && (e.variant ?? "") === variant
        );
        const n = group.length;
        const intended = INTENDED_METRIC_BY_VARIANT[variant] ?? null;
        const intCount = (pick: (e: ReplayEntry) => Array<{ metric: string; final: MetricVerdict }>) =>
          intended
            ? group.filter(
                (e) => pick(e).find((m) => m.metric === intended)?.final === "REGRESSION"
              ).length
            : 0;
        const ovCount = (pick: (e: ReplayEntry) => OverallVerdict) =>
          group.filter((e) => pick(e) === "REGRESSION").length;
        console.log(
          `| \`${cond}\` | \`${variant}\` | \`${intended ?? "n/a"}\` | ${n} | ${fmtPct(intCount((e) => e.oldMetrics), n)} | ${fmtPct(intCount((e) => e.new05Metrics), n)} | ${fmtPct(intCount((e) => e.new01Metrics), n)} | ${fmtPct(ovCount((e) => e.oldOverall), n)} | ${fmtPct(ovCount((e) => e.new05Overall), n)} | ${fmtPct(ovCount((e) => e.new01Overall), n)} |`
        );
      }
    }
  }

  if (totalMismatches > 0) {
    process.exit(1);
  }
}

main();
