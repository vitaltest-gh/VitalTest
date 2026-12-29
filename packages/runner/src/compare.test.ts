import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CompareCliOptionsSchema } from "./cliOptions.js";
import { summarizeLongTasks } from "./collect/longTasks.js";
import { CLICK_METRIC_RULE, METRIC_RULES } from "./compareConfig.js";
import {
  buildAbbaSchedule,
  buildCompareMetricRow,
  computeOverallVerdict,
  evaluateMetricVerdict,
  formatCompareMarkdown,
  getLossRegime,
  resolveConfirmedVerdict,
} from "./compareCore.js";
import { reconcileTransfer } from "./collect/nodeMetrics.js";
import { evaluateTargetHealthAcrossPasses } from "./targetHealth.js";
import { CompareResultSchema, type CompareResult } from "./compare.schema.js";
import {
  computeMinimumDetectable,
  formatAaSummaryMarkdown,
  formatAbSummaryMarkdown,
  formatRealPageAaSummaryMarkdown,
  loadRealPageAaEntries,
  summarizeAa,
  summarizeAb,
  summarizeRealPageAa,
  type AaEntry,
  type AbEntry,
  type RealPageAaEntry,
} from "./compareSummary.js";

describe("getLossRegime", () => {
  it("classifies 0, low (<= 1%), and resilience (> 1%) loss percentages", () => {
    expect(getLossRegime(0)).toBe("loss-free");
    expect(getLossRegime(0.5)).toBe("low");
    expect(getLossRegime(1)).toBe("low");
    expect(getLossRegime(1.01)).toBe("resilience");
    expect(getLossRegime(3)).toBe("resilience");
  });
});

describe("buildAbbaSchedule", () => {
  it("alternates base/head in ABBA order across pairs", () => {
    expect(buildAbbaSchedule(3)).toEqual([
      "base",
      "head",
      "head",
      "base",
      "base",
      "head",
    ]);
  });

  it("continues parity cleanly when starting confirmation pairs", () => {
    expect(buildAbbaSchedule(3, 3)).toEqual([
      "head",
      "base",
      "base",
      "head",
      "head",
      "base",
    ]);
  });
});

describe("evaluateMetricVerdict (per-metric rules & hand-computed edge cases)", () => {
  it("flags payload-like +19% transferred KB under 5% / 5 KB rule", () => {
    expect(
      evaluateMetricVerdict({
        metric: "totalTransferredKb",
        lossRegime: "loss-free",
        baseMedian: 1033.3,
        headMedian: 1229.6,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      })
    ).toMatchObject({ verdict: "REGRESSION", regimePolicy: "verdict", confirmRequired: false });
  });

  it("flags +14% LCP in loss-free, marks confirmRequired in low loss, and does not flag in resilience", () => {
    expect(
      evaluateMetricVerdict({
        metric: "lcpMs",
        lossRegime: "loss-free",
        baseMedian: 2956,
        headMedian: 3370,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      })
    ).toMatchObject({ verdict: "REGRESSION", regimePolicy: "verdict", confirmRequired: false });

    expect(
      evaluateMetricVerdict({
        metric: "lcpMs",
        lossRegime: "low",
        baseMedian: 2956,
        headMedian: 3370,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      })
    ).toMatchObject({
      verdict: "REGRESSION",
      regimePolicy: "confirmRequired",
      confirmRequired: true,
    });

    expect(
      evaluateMetricVerdict({
        metric: "lcpMs",
        lossRegime: "resilience",
        baseMedian: 2956,
        headMedian: 3370,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      })
    ).toMatchObject({ verdict: "NO_VERDICT", regimePolicy: "noVerdict", confirmRequired: false });
  });

  it("handles zero baseline strictly against floor", () => {
    expect(
      evaluateMetricVerdict({
        metric: "tbtMs",
        lossRegime: "loss-free",
        baseMedian: 0,
        headMedian: 0,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      })
    ).toMatchObject({ verdict: "UNCHANGED", deltaAbs: 0, deltaPct: 0 });

    // 0 -> 50 ms is <= floor (50 ms), so UNCHANGED
    expect(
      evaluateMetricVerdict({
        metric: "tbtMs",
        lossRegime: "loss-free",
        baseMedian: 0,
        headMedian: 50,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      })
    ).toMatchObject({ verdict: "UNCHANGED", deltaAbs: 50, deltaPct: null });

    // 0 -> 60 ms is > floor (50 ms), so REGRESSION
    expect(
      evaluateMetricVerdict({
        metric: "tbtMs",
        lossRegime: "loss-free",
        baseMedian: 0,
        headMedian: 60,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      })
    ).toMatchObject({ verdict: "REGRESSION", deltaAbs: 60, deltaPct: null });
  });

  it("treats equal values as UNCHANGED", () => {
    expect(
      evaluateMetricVerdict({
        metric: "lcpMs",
        lossRegime: "loss-free",
        baseMedian: 2500,
        headMedian: 2500,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      })
    ).toMatchObject({ verdict: "UNCHANGED", deltaAbs: 0, deltaPct: 0 });
  });

  it("detects REGRESSION and IMPROVEMENT symmetrically when both rules pass", () => {
    // lcpMs: 10% / 50 ms -> 1000 -> 1150 (+15%, +150ms) => REGRESSION
    expect(
      evaluateMetricVerdict({
        metric: "lcpMs",
        lossRegime: "loss-free",
        baseMedian: 1000,
        headMedian: 1150,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      })
    ).toMatchObject({ verdict: "REGRESSION", deltaAbs: 150, deltaPct: 15 });

    // 1000 -> 850 (-15%, -150ms) => IMPROVEMENT
    expect(
      evaluateMetricVerdict({
        metric: "lcpMs",
        lossRegime: "loss-free",
        baseMedian: 1000,
        headMedian: 850,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      })
    ).toMatchObject({ verdict: "IMPROVEMENT", deltaAbs: -150, deltaPct: -15 });
  });

  it("returns UNCHANGED on floor vs relative conflict", () => {
    // clickToPaintMs.*: 20% / 10 ms -> 20 -> 28 (+40%, +8 <= 10 floor)
    expect(
      evaluateMetricVerdict({
        metric: "clickToPaintMs.add-to-cart",
        lossRegime: "loss-free",
        baseMedian: 20,
        headMedian: 28,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      }).verdict
    ).toBe("UNCHANGED");

    // lcpMs: 10% / 50 ms -> 1000 -> 1080 (+80 > 50 floor, +8% <= 10%)
    expect(
      evaluateMetricVerdict({
        metric: "lcpMs",
        lossRegime: "loss-free",
        baseMedian: 1000,
        headMedian: 1080,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      }).verdict
    ).toBe("UNCHANGED");

    // clickToPaintMs.add-to-cart: 20 -> 32 (+60% > 20%, +12 > 10 floor) => REGRESSION
    expect(
      evaluateMetricVerdict({
        metric: "clickToPaintMs.add-to-cart",
        lossRegime: "loss-free",
        baseMedian: 20,
        headMedian: 32,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      }).verdict
    ).toBe("REGRESSION");
  });

  it("suppresses tbtMs verdict when CPU throttle is not verified on all passes", () => {
    expect(
      evaluateMetricVerdict({
        metric: "tbtMs",
        lossRegime: "loss-free",
        baseMedian: 500,
        headMedian: 600,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: false,
      }).verdict
    ).toBe("NO_VERDICT");
  });

  it("suppresses only totalTransferredKb to NO_VERDICT on transfer MISMATCH while other metrics still verdict", () => {
    const bytesRow = buildCompareMetricRow({
      metric: "totalTransferredKb",
      baseValues: [1000, 1000, 1000],
      headValues: [1300, 1300, 1300],
      lossRegime: "loss-free",
      baseInsufficient: false,
      headInsufficient: false,
      allCpuThrottleVerified: true,
      allTransferVerified: false,
    });
    expect(bytesRow.finalVerdict).toBe("NO_VERDICT");
    expect(bytesRow.reason).toContain("MISMATCH");

    const lcpRow = buildCompareMetricRow({
      metric: "lcpMs",
      baseValues: [2000, 2000, 2000],
      headValues: [2500, 2500, 2500],
      lossRegime: "loss-free",
      baseInsufficient: false,
      headInsufficient: false,
      allCpuThrottleVerified: true,
      allTransferVerified: false,
    });
    expect(lcpRow.finalVerdict).toBe("REGRESSION");
  });

  it("marks jsHeapPeakMb informational and insufficient side INCONCLUSIVE", () => {
    expect(
      evaluateMetricVerdict({
        metric: "jsHeapPeakMb",
        lossRegime: "loss-free",
        baseMedian: 10,
        headMedian: 30,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      }).verdict
    ).toBe("INFORMATIONAL");

    expect(
      evaluateMetricVerdict({
        metric: "lcpMs",
        lossRegime: "loss-free",
        baseMedian: 2000,
        headMedian: 5000,
        baseInsufficient: true,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      }).verdict
    ).toBe("INCONCLUSIVE");
  });
});

describe("confirm-on-flag and row builder", () => {
  it("persists matching verdicts, flips disagreements to UNCONFIRMED (noise), and handles INCONCLUSIVE", () => {
    expect(resolveConfirmedVerdict("REGRESSION", "REGRESSION")).toBe("REGRESSION");
    expect(resolveConfirmedVerdict("IMPROVEMENT", "IMPROVEMENT")).toBe("IMPROVEMENT");
    expect(resolveConfirmedVerdict("REGRESSION", "UNCHANGED")).toBe(
      "UNCONFIRMED (noise)"
    );
    expect(resolveConfirmedVerdict("REGRESSION", "IMPROVEMENT")).toBe(
      "UNCONFIRMED (noise)"
    );
    expect(resolveConfirmedVerdict("REGRESSION", "INCONCLUSIVE")).toBe("INCONCLUSIVE");
    expect(resolveConfirmedVerdict("IMPROVEMENT", "INCONCLUSIVE")).toBe("INCONCLUSIVE");
    expect(resolveConfirmedVerdict("UNCHANGED", "INCONCLUSIVE")).toBe("INCONCLUSIVE");
    expect(resolveConfirmedVerdict("INFORMATIONAL", "INCONCLUSIVE")).toBe("INFORMATIONAL");
    expect(resolveConfirmedVerdict("NO_VERDICT", "INCONCLUSIVE")).toBe("NO_VERDICT");
    expect(resolveConfirmedVerdict("UNCHANGED", "REGRESSION")).toBe("UNCHANGED");
  });

  it("trust fix: marks EVERY verdict metric INCONCLUSIVE on round-1 or confirm-round insufficiency", () => {
    const round1Insufficient = ["lcpMs", "fcpMs", "tbtMs", "totalTransferredKb", "clickToPaintMs.add-to-cart"].map(
      (metric) =>
        buildCompareMetricRow({
          metric,
          baseValues: [100, 100, 100],
          headValues: [100, 100],
          lossRegime: "loss-free",
          baseInsufficient: false,
          headInsufficient: true,
          allCpuThrottleVerified: true,
        })
    );
    for (const row of round1Insufficient) {
      expect(row.firstRoundVerdict).toBe("INCONCLUSIVE");
      expect(row.finalVerdict).toBe("INCONCLUSIVE");
    }

    const confirmInsufficientUnchanged = buildCompareMetricRow({
      metric: "lcpMs",
      baseValues: [2000, 2000, 2000],
      headValues: [2010, 2010, 2010],
      lossRegime: "loss-free",
      baseInsufficient: false,
      headInsufficient: false,
      allCpuThrottleVerified: true,
      combinedBaseValues: [2000, 2000, 2000, 2000, 2000, 2000],
      combinedHeadValues: [2010, 2010, 2010, 2010, 2010],
      combinedAllCpuThrottleVerified: true,
      combinedBaseInsufficient: false,
      combinedHeadInsufficient: true,
    });
    expect(confirmInsufficientUnchanged.firstRoundVerdict).toBe("UNCHANGED");
    expect(confirmInsufficientUnchanged.finalVerdict).toBe("INCONCLUSIVE");

    const infoOnInsufficient = buildCompareMetricRow({
      metric: "longTaskTotalMs",
      baseValues: [400, 400, 400],
      headValues: [420, 420],
      lossRegime: "loss-free",
      baseInsufficient: false,
      headInsufficient: true,
      allCpuThrottleVerified: true,
    });
    expect(infoOnInsufficient.finalVerdict).toBe("INFORMATIONAL");
  });

  it("summarizes long tasks (count, total full duration, and TBT) excluding pre-FCP and probe windows", () => {
    expect(summarizeLongTasks([{ startTime: 500, duration: 120 }], null)).toEqual({
      tbtMs: null,
      longTaskCount: 0,
      longTaskTotalMs: null,
    });

    const summary = summarizeLongTasks(
      [
        { startTime: 100, duration: 90 }, // before FCP (200) -> excluded
        { startTime: 300, duration: 120 }, // valid: blocking 70
        { startTime: 500, duration: 250 }, // overlaps probe [499, 760] -> excluded
        { startTime: 900, duration: 80 }, // valid: blocking 30
        { startTime: 1100, duration: 50 }, // valid: blocking 0, full duration 50
      ],
      200,
      [{ start: 502, end: 745 }]
    );
    expect(summary).toEqual({
      tbtMs: 100,
      longTaskCount: 3,
      longTaskTotalMs: 250,
    });
  });

  it("buildCompareMetricRow keeps first-round and flips final verdict when extra pairs dilute delta", () => {
    // lcpMs rule is 10% / 50 ms.
    // Round 1: base=1000, head=1150 (+15%, +150ms) => REGRESSION
    // Combined: base=1025, head=1090 (+6.34%, +65ms) => UNCONFIRMED (noise)
    const row = buildCompareMetricRow({
      metric: "lcpMs",
      baseValues: [1000, 1000, 1000],
      headValues: [1150, 1150, 1150],
      lossRegime: "low",
      baseInsufficient: false,
      headInsufficient: false,
      allCpuThrottleVerified: true,
      combinedBaseValues: [1000, 1000, 1000, 1050, 1050, 1050],
      combinedHeadValues: [1150, 1150, 1150, 1030, 1030, 1030],
      combinedAllCpuThrottleVerified: true,
      combinedBaseInsufficient: false,
      combinedHeadInsufficient: false,
    });
    expect(row.firstRoundVerdict).toBe("REGRESSION");
    expect(row.finalVerdict).toBe("UNCONFIRMED (noise)");
    expect(row.confirmRequired).toBe(true);
    expect(row.baseMedian).toBe(1025);
    expect(row.headMedian).toBe(1090);
    expect(row.reason).toContain("+3 confirmation pairs");
  });

  it("buildCompareMetricRow persists REGRESSION when combined passes stay above threshold and separated", () => {
    const row = buildCompareMetricRow({
      metric: "totalTransferredKb",
      baseValues: [1000, 1000, 1000],
      headValues: [1100, 1100, 1100],
      lossRegime: "low",
      baseInsufficient: false,
      headInsufficient: false,
      allCpuThrottleVerified: true,
      combinedBaseValues: [1000, 1000, 1000, 1000, 1000, 1000],
      combinedHeadValues: [1100, 1100, 1100, 1090, 1110, 1100],
      combinedAllCpuThrottleVerified: true,
      combinedBaseInsufficient: false,
      combinedHeadInsufficient: false,
    });
    expect(row.firstRoundVerdict).toBe("REGRESSION");
    expect(row.finalVerdict).toBe("REGRESSION");
    expect(row.practicalFlag).toBe(true);
    expect(row.separationFlag).toBe(true);
    expect(row.nBase).toBe(6);
    expect(row.nHead).toBe(6);
    expect(row.pValue).toBeCloseTo(2 / 924, 5);
  });

  it("noise-aware rule cases: fixture tight, self-compare overlapping, one outlier, identical, constant different", () => {
    // 1. Fixture-like (tight, non-overlapping 6 vs 6) -> REGRESSION
    const fixtureRow = buildCompareMetricRow({
      metric: "lcpMs",
      baseValues: [2910, 2912, 2914],
      headValues: [3320, 3328, 3334],
      lossRegime: "loss-free",
      baseInsufficient: false,
      headInsufficient: false,
      allCpuThrottleVerified: true,
      combinedBaseValues: [2910, 2912, 2914, 2908, 2912, 2916],
      combinedHeadValues: [3320, 3328, 3334, 3324, 3330, 3338],
      combinedAllCpuThrottleVerified: true,
    });
    expect(fixtureRow.finalVerdict).toBe("REGRESSION");
    expect(fixtureRow.practicalFlag).toBe(true);
    expect(fixtureRow.separationFlag).toBe(true);

    // 2. Self-compare-like overlapping shape (from live demoblaze.com run) -> UNCONFIRMED (within noise)
    const selfCompareRow = buildCompareMetricRow({
      metric: "lcpMs",
      baseValues: [780, 836, 1436],
      headValues: [628, 1112, 1380],
      lossRegime: "loss-free",
      baseInsufficient: false,
      headInsufficient: false,
      allCpuThrottleVerified: true,
      combinedBaseValues: [780, 836, 1436, 800, 840, 1420],
      combinedHeadValues: [628, 1112, 1380, 1100, 1120, 1360],
      combinedAllCpuThrottleVerified: true,
    });
    expect(selfCompareRow.practicalFlag).toBe(true);
    expect(selfCompareRow.separationFlag).toBe(false);
    expect(selfCompareRow.finalVerdict).toBe("UNCONFIRMED (within noise)");

    // 3. One-outlier case: combined base med=1002.5, head med=1122.5 (+120 ms, +11.97% > 10%)
    // with heavy overlap (base has 1390, 1400; head has 980, 995) -> UNCONFIRMED (within noise)
    const outlierRow = buildCompareMetricRow({
      metric: "lcpMs",
      baseValues: [990, 1000, 1400],
      headValues: [980, 1120, 1130],
      lossRegime: "loss-free",
      baseInsufficient: false,
      headInsufficient: false,
      allCpuThrottleVerified: true,
      combinedBaseValues: [990, 1000, 1400, 1000, 1005, 1390],
      combinedHeadValues: [980, 1120, 1130, 995, 1125, 1140],
      combinedAllCpuThrottleVerified: true,
    });
    expect(outlierRow.practicalFlag).toBe(true);
    expect(outlierRow.separationFlag).toBe(false);
    expect(outlierRow.finalVerdict).toBe("UNCONFIRMED (within noise)");

    // 4. All-identical values on both sides -> UNCHANGED (no flag, p = 1)
    const identicalRow = buildCompareMetricRow({
      metric: "lcpMs",
      baseValues: [1000, 1000, 1000],
      headValues: [1000, 1000, 1000],
      lossRegime: "loss-free",
      baseInsufficient: false,
      headInsufficient: false,
      allCpuThrottleVerified: true,
    });
    expect(identicalRow.firstRoundVerdict).toBe("UNCHANGED");
    expect(identicalRow.finalVerdict).toBe("UNCHANGED");
    expect(identicalRow.practicalFlag).toBe(false);
    expect(identicalRow.pValue).toBe(1);

    // 5. Constant-but-different groups (bytes-like 6 vs 6) -> REGRESSION (p = 2/924 < 0.05)
    const bytesRow = buildCompareMetricRow({
      metric: "totalTransferredKb",
      baseValues: [1033.5, 1033.5, 1033.5],
      headValues: [1133.7, 1133.7, 1133.7],
      lossRegime: "loss-free",
      baseInsufficient: false,
      headInsufficient: false,
      allCpuThrottleVerified: true,
      combinedBaseValues: [1033.5, 1033.5, 1033.5, 1033.5, 1033.5, 1033.5],
      combinedHeadValues: [1133.7, 1133.7, 1133.7, 1133.7, 1133.7, 1133.7],
      combinedAllCpuThrottleVerified: true,
    });
    expect(bytesRow.finalVerdict).toBe("REGRESSION");
    expect(bytesRow.practicalFlag).toBe(true);
    expect(bytesRow.separationFlag).toBe(true);
    expect(bytesRow.pValue).toBeCloseTo(2 / 924, 5);
  });
});

describe("computeOverallVerdict", () => {
  it("prioritizes INCONCLUSIVE > RESILIENCE_ONLY > REGRESSION > UNCONFIRMED > IMPROVEMENT > UNCHANGED", () => {
    expect(
      computeOverallVerdict({
        lossRegime: "resilience",
        baseInsufficient: true,
        headInsufficient: false,
        metrics: [],
      })
    ).toBe("INCONCLUSIVE");
    expect(
      computeOverallVerdict({
        lossRegime: "resilience",
        baseInsufficient: false,
        headInsufficient: false,
        metrics: [{ finalVerdict: "NO_VERDICT" }],
      })
    ).toBe("RESILIENCE_ONLY");
    expect(
      computeOverallVerdict({
        lossRegime: "loss-free",
        baseInsufficient: false,
        headInsufficient: false,
        metrics: [
          { finalVerdict: "UNCONFIRMED (noise)" },
          { finalVerdict: "REGRESSION" },
        ],
      })
    ).toBe("REGRESSION");
    expect(
      computeOverallVerdict({
        lossRegime: "loss-free",
        baseInsufficient: false,
        headInsufficient: false,
        metrics: [{ finalVerdict: "UNCONFIRMED (noise)" }],
      })
    ).toBe("UNCONFIRMED (noise)");
    expect(
      computeOverallVerdict({
        lossRegime: "loss-free",
        baseInsufficient: false,
        headInsufficient: false,
        metrics: [{ finalVerdict: "IMPROVEMENT" }],
      })
    ).toBe("IMPROVEMENT");
    expect(
      computeOverallVerdict({
        lossRegime: "loss-free",
        baseInsufficient: false,
        headInsufficient: false,
        metrics: [
          { finalVerdict: "UNCHANGED" },
          { finalVerdict: "INFORMATIONAL" },
        ],
      })
    ).toBe("UNCHANGED");
  });
});

describe("CompareCliOptionsSchema, CompareResultSchema, and markdown", () => {
  it("enforces preset XOR presetFile", () => {
    expect(
      CompareCliOptionsSchema.safeParse({
        base: "http://localhost:4173",
        head: "http://localhost:4173/?regress=payload",
        preset: "india-4g-p20",
        pairs: "3",
        out: "./out",
        shaping: "auto",
      }).success
    ).toBe(true);

    expect(
      CompareCliOptionsSchema.safeParse({
        base: "a.json",
        head: "b.json",
        preset: "india-4g-p20",
        presetFile: "custom.json",
        pairs: "3",
        out: "./out",
        shaping: "netem",
      }).success
    ).toBe(false);

    expect(
      CompareCliOptionsSchema.safeParse({
        base: "a.json",
        head: "b.json",
        pairs: "3",
        out: "./out",
        shaping: "netem",
      }).success
    ).toBe(false);

    expect(
      CompareCliOptionsSchema.safeParse({
        base: "a.json",
        head: "b.json",
        preset: "india-4g-p20",
        pairs: "3",
        maxParallel: "2",
        out: "./out",
        shaping: "netem",
      }).success
    ).toBe(false);

    expect(
      CompareCliOptionsSchema.safeParse({
        base: "a.json",
        head: "b.json",
        preset: "india-4g-p20",
        pairs: "3",
        maxParallel: "1",
        out: "./out",
        shaping: "netem",
      }).success
    ).toBe(true);
  });

  it("validates CompareResultSchema and renders markdown report", () => {
    const sample: CompareResult = {
      schemaVersion: 1,
      timestamp: "2026-12-26T00:00:00.000Z",
      lossRegime: "low",
      confirmOnFlagTriggered: true,
      confirmExtraPairsRun: 3,
      overallVerdict: "REGRESSION",
      inconclusiveReason: null,
      ruleParameters: {
        metrics: METRIC_RULES,
        clickDefault: CLICK_METRIC_RULE,
        confirmExtraPairs: 3,
        maxConfirmExtraPairs: 3,
        separationAlpha: 0.05,
        lowLossMaxPct: 1,
        maxCpuThrottleRetriesPerSide: 5,
      },
      base: {
        flowName: "base",
        stepCount: 1,
        requiredPairs: 6,
        validPassCount: 6,
        totalAttempts: 6,
        cpuThrottleRetryCount: 0,
        insufficientValidPasses: false,
        allCpuThrottleVerified: true,
      },
      head: {
        flowName: "head",
        stepCount: 1,
        requiredPairs: 6,
        validPassCount: 6,
        totalAttempts: 6,
        cpuThrottleRetryCount: 0,
        insufficientValidPasses: false,
        allCpuThrottleVerified: true,
      },
      environment: {
        preset: {
          name: "c4-loss-1",
          schemaVersion: 1,
          verified: false,
          source: "test",
          origin: "custom",
          path: "fixtures/presets/flake/c4-loss-1.json",
        },
        shapingMethod: "netem",
        shapingFallbackReason: null,
        appliedLimits: { memoryMb: 2048, cpus: 2, source: "cgroup-v2" },
        notApplied: [],
        shapingProbe: null,
        versions: { node: "v24.24.0", playwright: "1.65.2", chromium: "159.0.0.0" },
        host: {
          platform: "linux",
          arch: "x64",
          osRelease: "6.8.0",
          cpuModel: "Test CPU",
          cpuCores: 2,
          totalMemoryMb: 4096,
        },
        cpuBenchmark: { workload: "bench", runsMs: [10], medianMs: 10 },
        heapSampleIntervalMs: 50,
      },
      metrics: [
        buildCompareMetricRow({
          metric: "lcpMs",
          baseValues: [2000, 2000, 2000],
          headValues: [2300, 2300, 2300],
          lossRegime: "low",
          baseInsufficient: false,
          headInsufficient: false,
          allCpuThrottleVerified: true,
        }),
      ],
      passes: [],
      warnings: ["sample warning"],
    };

    const parsed = CompareResultSchema.parse(sample);
    const md = formatCompareMarkdown(parsed);
    expect(md).toContain("`REGRESSION`");
    expect(md).toContain("`lcpMs`");
    expect(md).toContain(">10% & >50 ms (confirmReq)");
    expect(md).toContain("+300.0 ms");
    expect(md).toContain("+15.0%");
    expect(md).toContain("sample warning");
  });
});

describe("compareSummary (A/A and A/B aggregation)", () => {
  it("computes A/A per-metric FP rates and tbtMs median head/base effective CPU slowdown ratio", () => {
    const entries: AaEntry[] = [
      {
        condition: "c1-rate-latency",
        repeat: "rep-01",
        result: {
          overallVerdict: "UNCHANGED",
          lossRegime: "loss-free",
          confirmOnFlagTriggered: false,
          metrics: [
            {
              metric: "lcpMs",
              firstRoundVerdict: "UNCHANGED",
              finalVerdict: "UNCHANGED",
            },
            {
              metric: "tbtMs",
              firstRoundVerdict: "UNCHANGED",
              finalVerdict: "UNCHANGED",
            },
          ],
          passes: [
            {
              side: "base",
              valid: true,
              cpuThrottle: { preEffectiveSlowdown: 4.0, postEffectiveSlowdown: 4.0 },
            },
            {
              side: "head",
              valid: true,
              cpuThrottle: { preEffectiveSlowdown: 4.4, postEffectiveSlowdown: 4.4 },
            },
          ],
        },
      },
      {
        condition: "c1-rate-latency",
        repeat: "rep-02",
        result: {
          overallVerdict: "UNCONFIRMED (noise)",
          lossRegime: "loss-free",
          confirmOnFlagTriggered: true,
          metrics: [
            {
              metric: "lcpMs",
              firstRoundVerdict: "REGRESSION",
              finalVerdict: "UNCONFIRMED (noise)",
            },
            {
              metric: "tbtMs",
              firstRoundVerdict: "UNCHANGED",
              finalVerdict: "UNCHANGED",
            },
          ],
          passes: [
            {
              side: "base",
              valid: true,
              cpuThrottle: { preEffectiveSlowdown: 4.0, postEffectiveSlowdown: 4.0 },
            },
            {
              side: "head",
              valid: true,
              cpuThrottle: { preEffectiveSlowdown: 4.0, postEffectiveSlowdown: 4.0 },
            },
          ],
        },
      },
      {
        condition: "c1-rate-latency",
        repeat: "rep-03",
        result: {
          overallVerdict: "REGRESSION",
          lossRegime: "loss-free",
          confirmOnFlagTriggered: true,
          metrics: [
            {
              metric: "lcpMs",
              firstRoundVerdict: "REGRESSION",
              finalVerdict: "REGRESSION",
            },
            {
              metric: "tbtMs",
              firstRoundVerdict: "UNCHANGED",
              finalVerdict: "UNCHANGED",
            },
          ],
          passes: [
            {
              side: "base",
              valid: true,
              cpuThrottle: { preEffectiveSlowdown: 4.0, postEffectiveSlowdown: 4.0 },
            },
            {
              side: "head",
              valid: true,
              cpuThrottle: { preEffectiveSlowdown: 3.6, postEffectiveSlowdown: 3.6 },
            },
          ],
        },
      },
      {
        condition: "c1-rate-latency",
        repeat: "rep-04",
        result: {
          overallVerdict: "INCONCLUSIVE",
          lossRegime: "loss-free",
          confirmOnFlagTriggered: false,
          metrics: [],
        },
      },
      {
        condition: "c1-rate-latency",
        repeat: "rep-05",
        result: null,
      },
    ];

    const [summary] = summarizeAa(entries);
    expect(summary).toMatchObject({
      condition: "c1-rate-latency",
      totalComparisons: 5,
      missingOrFailed: 1,
      inconclusive: 1,
      validComparisons: 3,
      firstRoundAnyVerdictCount: 2,
      firstRoundAnyVerdictRate: 0.6667,
      anyVerdictCount: 1,
      anyVerdictRate: 0.3333,
      anyUnconfirmedCount: 1,
      anyUnconfirmedRate: 0.3333,
      confirmTriggeredCount: 2,
      tbtMedianCpuSlowdownRatio: 1,
    });
    expect(summary!.perMetric["lcpMs"]).toMatchObject({
      falsePositiveCount: 1,
      falsePositiveRate: 0.3333,
    });
    expect(summary!.perMetric["tbtMs"]).toMatchObject({
      falsePositiveCount: 0,
      falsePositiveRate: 0,
      medianEffectiveSlowdownRatio: 1,
    });
    const md = formatAaSummaryMarkdown([summary!]);
    expect(md).toContain("1/3 (33.3%)");
    expect(md).toContain("1.000x");
  });

  it("computes A/B detection rate, median deltas, and minimum-detectable table", () => {
    const entries: AbEntry[] = [
      {
        condition: "c1-rate-latency",
        variant: "payload-50k",
        repeat: "rep-01",
        result: {
          overallVerdict: "UNCHANGED",
          lossRegime: "loss-free",
          confirmOnFlagTriggered: false,
          metrics: [
            {
              metric: "lcpMs",
              unit: "ms",
              deltaAbs: 100,
              deltaPct: 3.4,
              firstRoundVerdict: "UNCHANGED",
              finalVerdict: "UNCHANGED",
            },
          ],
        },
      },
      {
        condition: "c1-rate-latency",
        variant: "payload-100k",
        repeat: "rep-01",
        result: {
          overallVerdict: "REGRESSION",
          lossRegime: "loss-free",
          confirmOnFlagTriggered: true,
          metrics: [
            {
              metric: "lcpMs",
              unit: "ms",
              deltaAbs: 210,
              deltaPct: 7.2,
              firstRoundVerdict: "REGRESSION",
              finalVerdict: "REGRESSION",
            },
            {
              metric: "totalTransferredKb",
              unit: "KB",
              deltaAbs: 100.2,
              deltaPct: 9.7,
              firstRoundVerdict: "REGRESSION",
              finalVerdict: "REGRESSION",
            },
          ],
        },
      },
      {
        condition: "c1-rate-latency",
        variant: "payload",
        repeat: "rep-01",
        result: {
          overallVerdict: "REGRESSION",
          lossRegime: "loss-free",
          confirmOnFlagTriggered: true,
          metrics: [
            {
              metric: "lcpMs",
              unit: "ms",
              deltaAbs: 420,
              deltaPct: 14.4,
              firstRoundVerdict: "REGRESSION",
              finalVerdict: "REGRESSION",
            },
          ],
        },
      },
    ];

    const summaries = summarizeAb(entries);
    const minRows = computeMinimumDetectable(summaries);
    expect(minRows).toEqual([
      {
        condition: "c1-rate-latency",
        family: "payload",
        intendedMetric: "lcpMs",
        smallestVariant: "payload-100k",
        detectionRate: 1,
        checkedVariants: ["payload-50k", "payload-100k", "payload"],
      },
    ]);

    const md = formatAbSummaryMarkdown(summaries);
    expect(md).toContain("Minimum detectable regression");
    expect(md).toContain("`payload-100k`");
    expect(md).toContain("+210.0 ms");
    expect(md).toContain("+7.2%");
  });

  it("summarizes real-page A/A deltas, flagged metrics, bytes diff, and total requests", () => {
    const entries: RealPageAaEntry[] = [
      {
        repeat: "rep-01",
        result: {
          overallVerdict: "UNCHANGED",
          lossRegime: "loss-free",
          confirmOnFlagTriggered: false,
          metrics: [
            {
              metric: "lcpMs",
              unit: "ms",
              deltaAbs: -40,
              deltaPct: -2,
              firstRoundVerdict: "UNCHANGED",
              finalVerdict: "UNCHANGED",
            },
            {
              metric: "totalTransferredKb",
              unit: "KB",
              baseMedian: 500,
              headMedian: 500,
              deltaAbs: 0,
              deltaPct: 0,
              firstRoundVerdict: "UNCHANGED",
              finalVerdict: "UNCHANGED",
            },
          ],
          passes: [
            {
              side: "base",
              valid: true,
              documentStatus: 200,
              requestCount: 12,
              cpuThrottle: { preEffectiveSlowdown: 4, postEffectiveSlowdown: 4 },
            },
            {
              side: "head",
              valid: true,
              documentStatus: 200,
              requestCount: 12,
              cpuThrottle: { preEffectiveSlowdown: 4, postEffectiveSlowdown: 4 },
            },
          ],
        },
      },
      {
        repeat: "rep-02",
        result: {
          overallVerdict: "UNCONFIRMED (noise)",
          lossRegime: "loss-free",
          confirmOnFlagTriggered: true,
          metrics: [
            {
              metric: "lcpMs",
              unit: "ms",
              deltaAbs: 220,
              deltaPct: 11,
              firstRoundVerdict: "REGRESSION",
              finalVerdict: "UNCONFIRMED (noise)",
            },
            {
              metric: "totalTransferredKb",
              unit: "KB",
              baseMedian: 500,
              headMedian: 512.5,
              deltaAbs: 12.5,
              deltaPct: 2.5,
              firstRoundVerdict: "UNCHANGED",
              finalVerdict: "UNCHANGED",
            },
          ],
          passes: [
            {
              side: "base",
              valid: true,
              documentStatus: 200,
              requestCount: 14,
              cpuThrottle: { preEffectiveSlowdown: 4, postEffectiveSlowdown: 4 },
            },
            {
              side: "head",
              valid: true,
              documentStatus: 200,
              requestCount: 15,
              cpuThrottle: { preEffectiveSlowdown: 4, postEffectiveSlowdown: 4 },
            },
          ],
        },
      },
    ];

    const summary = summarizeRealPageAa(entries);
    expect(summary).toMatchObject({
      totalComparisons: 2,
      validComparisons: 2,
      firstRoundAnyVerdictCount: 1,
      firstRoundAnyVerdictRate: 0.5,
      finalAnyVerdictCount: 0,
      finalAnyVerdictRate: 0,
      totalRequests: 53,
      bytesDifferedRuns: 1,
    });
    expect(summary.firstRoundFlagMetricCounts).toEqual({ lcpMs: 1 });
    expect(summary.perMetric.find((m) => m.metric === "lcpMs")).toMatchObject({
      medianAbs: 90,
      minAbs: -40,
      maxAbs: 220,
      medianPct: 4.5,
      minPct: -2,
      maxPct: 11,
    });
    const md = formatRealPageAaSummaryMarkdown(summary);
    expect(md).toContain("53");
    expect(md).toContain("1/2");
    expect(md).toContain("`lcpMs` (1)");
    expect(md).toContain("yes");
  });

  it("reads first error line from compare-error.json in failed repeats", () => {
    const dir = mkdtempSync(join(tmpdir(), "vitaltest-err-summary-"));
    try {
      const repDir = join(dir, "rep-01");
      mkdirSync(repDir, { recursive: true });
      writeFileSync(
        join(repDir, "compare-error.json"),
        JSON.stringify({
          message: "Boom on line 1\nSecond detail line",
          stack: "Error: Boom\n at test",
          phase: "measure:initial",
          side: "base",
          attempt: 1,
          partialPasses: [],
        }),
        "utf8"
      );
      const entries = loadRealPageAaEntries(dir);
      expect(entries).toHaveLength(1);
      expect(entries[0]!.errorLine).toBe("Boom on line 1");
      const summary = summarizeRealPageAa(entries);
      const md = formatRealPageAaSummaryMarkdown(summary);
      expect(md).toContain("MISSING/FAILED");
      expect(md).toContain("Boom on line 1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Step 2.4b hardening tests (M02, M03, M06, M18, COR-02, COR-03)", () => {
  it("M02: REGRESSION floor boundary is strict (diff === floor is UNCHANGED)", () => {
    // lcpMs: floor=50 ms, rel=10%; 100 -> 150 is +50% and exact +50 ms === floor.
    expect(
      evaluateMetricVerdict({
        metric: "lcpMs",
        lossRegime: "loss-free",
        baseMedian: 100,
        headMedian: 150,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      }).verdict
    ).toBe("UNCHANGED");
  });

  it("M03: IMPROVEMENT requires BOTH relative AND absolute floor thresholds", () => {
    // Large relative drop (-40%), below floor (-40 ms <= 50 ms) => UNCHANGED
    expect(
      evaluateMetricVerdict({
        metric: "lcpMs",
        lossRegime: "loss-free",
        baseMedian: 100,
        headMedian: 60,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      }).verdict
    ).toBe("UNCHANGED");

    // Large absolute drop (-100 ms > 50 ms), below relative (-5% <= 10%) => UNCHANGED
    expect(
      evaluateMetricVerdict({
        metric: "lcpMs",
        lossRegime: "loss-free",
        baseMedian: 2000,
        headMedian: 1900,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      }).verdict
    ).toBe("UNCHANGED");
  });

  it("M06: computeOverallVerdict returns UNMEASURABLE when targetUnmeasurable is true", () => {
    expect(
      computeOverallVerdict({
        lossRegime: "loss-free",
        baseInsufficient: false,
        headInsufficient: false,
        targetUnmeasurable: true,
        metrics: [{ finalVerdict: "UNCHANGED" }],
      })
    ).toBe("UNMEASURABLE");
  });

  it("M18: reconcileTransfer flags 10% divergence (> 5% tolerance) as MISMATCH", () => {
    const dir = mkdtempSync(join(tmpdir(), "vitaltest-m18-"));
    try {
      const harPath = join(dir, "m18.har");
      writeFileSync(
        harPath,
        JSON.stringify({
          log: {
            entries: [
              {
                request: { url: "https://example.com/" },
                response: { status: 200, _transferSize: 90 * 1024 },
              },
            ],
          },
        }),
        "utf8"
      );
      const recon = reconcileTransfer(100, harPath);
      expect(recon.status).toBe("MISMATCH");
      expect(recon.diffPct).toBeCloseTo(10, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("COR-02: evaluates target health across EVERY counted pass and flags inter-pass changes", () => {
    const healthy = {
      requestedUrl: "https://app.example/",
      requestedOrigin: "https://app.example",
      finalUrl: "https://app.example/",
      finalOrigin: "https://app.example",
      status: 200,
      title: "App",
      documentBytes: 1000,
    };
    const err500 = { ...healthy, status: 500 };
    const changedOrigin = {
      ...healthy,
      finalUrl: "https://login.other.example/",
      finalOrigin: "https://login.other.example",
    };
    const tinyBody = { ...healthy, documentBytes: 50 };
    const changedTitle = { ...healthy, title: "App - Maintenance" };

    const res500 = evaluateTargetHealthAcrossPasses({
      basePasses: [healthy, healthy],
      headPasses: [healthy, err500],
    });
    expect(res500.unmeasurable).toBe(true);
    expect(res500.reasons.join(" ")).toContain("target health changed between passes");

    const resOrigin = evaluateTargetHealthAcrossPasses({
      basePasses: [healthy, changedOrigin],
      headPasses: [healthy, healthy],
    });
    expect(resOrigin.unmeasurable).toBe(true);
    expect(resOrigin.reasons.join(" ")).toContain("target health changed between passes");

    const resTiny = evaluateTargetHealthAcrossPasses({
      basePasses: [healthy, healthy],
      headPasses: [healthy, tinyBody],
    });
    expect(resTiny.unmeasurable).toBe(true);

    const resTitle = evaluateTargetHealthAcrossPasses({
      basePasses: [healthy, changedTitle],
      headPasses: [healthy, healthy],
    });
    expect(resTitle.unmeasurable).toBe(false);
    expect(resTitle.warnings.some((w) => /title/i.test(w))).toBe(true);
  });

  it("COR-03: non-finite values fail closed to NO_VERDICT (never UNCHANGED)", () => {
    const nanEval = evaluateMetricVerdict({
      metric: "lcpMs",
      lossRegime: "loss-free",
      baseMedian: Number.NaN,
      headMedian: 1000,
      baseInsufficient: false,
      headInsufficient: false,
      allCpuThrottleVerified: true,
    });
    expect(nanEval.verdict).toBe("NO_VERDICT");
    expect(nanEval.reason).toMatch(/non-finite/i);

    const infEval = evaluateMetricVerdict({
      metric: "lcpMs",
      lossRegime: "loss-free",
      baseMedian: 1000,
      headMedian: Number.POSITIVE_INFINITY,
      baseInsufficient: false,
      headInsufficient: false,
      allCpuThrottleVerified: true,
    });
    expect(infEval.verdict).toBe("NO_VERDICT");

    const row = buildCompareMetricRow({
      metric: "lcpMs",
      baseValues: [1000, Number.NaN, 1000],
      headValues: [1000, 1000, 1000],
      lossRegime: "loss-free",
      baseInsufficient: false,
      headInsufficient: false,
      allCpuThrottleVerified: true,
    });
    expect(row.finalVerdict).toBe("NO_VERDICT");
    expect(row.reason).toMatch(/non-finite/i);
  });
});
