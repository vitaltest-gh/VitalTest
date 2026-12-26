import { describe, expect, it } from "vitest";
import { CompareCliOptionsSchema } from "./cliOptions.js";
import {
  buildAbbaSchedule,
  buildCompareMetricRow,
  computeOverallVerdict,
  evaluateMetricVerdict,
  formatCompareMarkdown,
  getLossRegime,
  resolveConfirmedVerdict,
} from "./compareCore.js";
import { CompareResultSchema, type CompareResult } from "./compare.schema.js";
import {
  formatAaSummaryMarkdown,
  formatAbSummaryMarkdown,
  summarizeAa,
  summarizeAb,
  type AaEntry,
  type AbEntry,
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

describe("evaluateMetricVerdict (hand-computed edge cases)", () => {
  it("handles zero baseline strictly against floor", () => {
    expect(
      evaluateMetricVerdict({
        metric: "tbtMs",
        tier: "cpu-gated",
        floor: 50,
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
        tier: "cpu-gated",
        floor: 50,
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
        tier: "cpu-gated",
        floor: 50,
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
        tier: "verdict",
        floor: 50,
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
    // 1000 -> 1250: diff = +250 (>50), rel = +25% (>20%) => REGRESSION
    expect(
      evaluateMetricVerdict({
        metric: "lcpMs",
        tier: "verdict",
        floor: 50,
        lossRegime: "loss-free",
        baseMedian: 1000,
        headMedian: 1250,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      })
    ).toMatchObject({ verdict: "REGRESSION", deltaAbs: 250, deltaPct: 25 });

    // 1000 -> 750: diff = -250 (<-50), rel = -25% (<-20%) => IMPROVEMENT
    expect(
      evaluateMetricVerdict({
        metric: "lcpMs",
        tier: "verdict",
        floor: 50,
        lossRegime: "loss-free",
        baseMedian: 1000,
        headMedian: 750,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      })
    ).toMatchObject({ verdict: "IMPROVEMENT", deltaAbs: -250, deltaPct: -25 });
  });

  it("returns UNCHANGED on floor vs relative conflict", () => {
    // Relative > 20% (+50%) but abs diff 10 <= click floor 15
    expect(
      evaluateMetricVerdict({
        metric: "clickToPaintMs.add-to-cart",
        tier: "verdict",
        floor: 15,
        lossRegime: "loss-free",
        baseMedian: 20,
        headMedian: 30,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      }).verdict
    ).toBe("UNCHANGED");

    // Abs diff 100 > time floor 50, but relative = 10% <= 20%
    expect(
      evaluateMetricVerdict({
        metric: "lcpMs",
        tier: "verdict",
        floor: 50,
        lossRegime: "loss-free",
        baseMedian: 1000,
        headMedian: 1100,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      }).verdict
    ).toBe("UNCHANGED");
  });

  it("suppresses tbtMs verdict when CPU throttle is not verified on all passes", () => {
    expect(
      evaluateMetricVerdict({
        metric: "tbtMs",
        tier: "cpu-gated",
        floor: 50,
        lossRegime: "loss-free",
        baseMedian: 500,
        headMedian: 900,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: false,
      }).verdict
    ).toBe("NO_VERDICT");
  });

  it("marks jsHeapPeakMb informational, resilience NO_VERDICT, and insufficient side INCONCLUSIVE", () => {
    expect(
      evaluateMetricVerdict({
        metric: "jsHeapPeakMb",
        tier: "informational",
        floor: 0.5,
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
        tier: "verdict",
        floor: 50,
        lossRegime: "resilience",
        baseMedian: 2000,
        headMedian: 5000,
        baseInsufficient: false,
        headInsufficient: false,
        allCpuThrottleVerified: true,
      }).verdict
    ).toBe("NO_VERDICT");

    expect(
      evaluateMetricVerdict({
        metric: "lcpMs",
        tier: "verdict",
        floor: 50,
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
    expect(resolveConfirmedVerdict("UNCHANGED", "REGRESSION")).toBe("UNCHANGED");
  });

  it("buildCompareMetricRow keeps first-round and flips final verdict when extra pairs dilute delta", () => {
    // Round 1 medians: base=1000, head=1300 (+30%, +300ms) => REGRESSION
    // Combined medians: base=[1000,1000,1000,1050,1050,1050]=>1025,
    //                   head=[1300,1300,1300,1020,1020,1020]=>1160 (+13.17%) => UNCONFIRMED (noise)
    const row = buildCompareMetricRow({
      metric: "lcpMs",
      baseValues: [1000, 1000, 1000],
      headValues: [1300, 1300, 1300],
      lossRegime: "loss-free",
      baseInsufficient: false,
      headInsufficient: false,
      allCpuThrottleVerified: true,
      combinedBaseValues: [1000, 1000, 1000, 1050, 1050, 1050],
      combinedHeadValues: [1300, 1300, 1300, 1020, 1020, 1020],
      combinedAllCpuThrottleVerified: true,
      combinedBaseInsufficient: false,
      combinedHeadInsufficient: false,
    });
    expect(row.firstRoundVerdict).toBe("REGRESSION");
    expect(row.finalVerdict).toBe("UNCONFIRMED (noise)");
    expect(row.baseMedian).toBe(1025);
    expect(row.headMedian).toBe(1160);
    expect(row.reason).toContain("+3 confirmation pairs");
  });

  it("buildCompareMetricRow persists REGRESSION when combined passes stay above threshold", () => {
    const row = buildCompareMetricRow({
      metric: "totalTransferredKb",
      baseValues: [1000, 1000, 1000],
      headValues: [1250, 1250, 1250],
      lossRegime: "low",
      baseInsufficient: false,
      headInsufficient: false,
      allCpuThrottleVerified: true,
      combinedBaseValues: [1000, 1000, 1000, 1000, 1000, 1000],
      combinedHeadValues: [1250, 1250, 1250, 1240, 1260, 1250],
      combinedAllCpuThrottleVerified: true,
      combinedBaseInsufficient: false,
      combinedHeadInsufficient: false,
    });
    expect(row.firstRoundVerdict).toBe("REGRESSION");
    expect(row.finalVerdict).toBe("REGRESSION");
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
        preset: "tier3-patchy-4g",
        pairs: "3",
        out: "./out",
        shaping: "auto",
      }).success
    ).toBe(true);

    expect(
      CompareCliOptionsSchema.safeParse({
        base: "a.json",
        head: "b.json",
        preset: "tier3-patchy-4g",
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
  });

  it("validates CompareResultSchema and renders markdown report", () => {
    const sample: CompareResult = {
      schemaVersion: 1,
      timestamp: "2026-12-26T00:00:00.000Z",
      lossRegime: "loss-free",
      confirmOnFlagTriggered: true,
      confirmExtraPairsRun: 3,
      overallVerdict: "REGRESSION",
      inconclusiveReason: null,
      ruleParameters: {
        relativeThreshold: 0.2,
        timeFloorMs: 50,
        clickFloorMs: 15,
        transferFloorKb: 5,
        heapFloorMb: 0.5,
        confirmExtraPairs: 3,
        maxConfirmExtraPairs: 3,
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
          name: "c1-rate-latency",
          schemaVersion: 1,
          verified: false,
          source: "test",
          origin: "custom",
          path: "fixtures/presets/flake/c1-rate-latency.json",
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
          headValues: [2600, 2600, 2600],
          lossRegime: "loss-free",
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
    expect(md).toContain("+600.0 ms");
    expect(md).toContain("+30.0%");
    expect(md).toContain("sample warning");
  });
});

describe("compareSummary (A/A and A/B aggregation)", () => {
  it("computes A/A false-positive and unconfirmed rates across repeats", () => {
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
    });
    const md = formatAaSummaryMarkdown([summary!]);
    expect(md).toContain("1/3 (33.3%)");
    expect(md).toContain("2/3 (66.7%)");
  });

  it("computes A/B detection rate on intended metric per variant", () => {
    const entries: AbEntry[] = [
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
              firstRoundVerdict: "REGRESSION",
              finalVerdict: "REGRESSION",
            },
            {
              metric: "totalTransferredKb",
              firstRoundVerdict: "REGRESSION",
              finalVerdict: "REGRESSION",
            },
          ],
        },
      },
      {
        condition: "c1-rate-latency",
        variant: "payload",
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
          ],
        },
      },
    ];

    const [summary] = summarizeAb(entries);
    expect(summary).toMatchObject({
      condition: "c1-rate-latency",
      variant: "payload",
      intendedMetric: "lcpMs",
      validComparisons: 2,
      intendedRegressionCount: 1,
      intendedDetectionRate: 0.5,
      intendedUnconfirmedCount: 1,
      intendedUnconfirmedRate: 0.5,
      overallRegressionCount: 1,
      overallDetectionRate: 0.5,
    });
    const md = formatAbSummaryMarkdown([summary!]);
    expect(md).toContain("1/2 (50.0%)");
  });
});
