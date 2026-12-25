import { describe, expect, it } from "vitest";
import type { FlakeRunRecord } from "./flakeAnalysis.js";
import {
  analyzeSensitivityCondition,
  computeBaseIncreaseFalseAlarmRates,
  computeIncreaseDetectionRates,
  formatSensitivityMarkdown,
} from "./sensitivityAnalysis.js";

function makeRun(
  runId: string,
  lcp: number | null,
  tbt: number | null,
  clickAdd: number | null,
  exitCode = 0
): FlakeRunRecord {
  return {
    runId,
    exitCode,
    results: {
      passCount: 3,
      validPassCount: lcp === null ? 0 : 3,
      insufficientValidPasses: lcp === null,
      metrics: {
        lcpMs: { median: lcp },
        fcpMs: { median: lcp === null ? null : 400 },
        tbtMs: { median: tbt },
        totalTransferredKb: { median: 1000 },
        jsHeapPeakMb: { median: 2 },
        clickToPaintMs: {
          search: { median: 300 },
          "add-to-cart": { median: clickAdd },
        },
      },
      passes: [
        { cpuThrottle: { baselineMs: 60, cpuThrottleVerified: true } },
      ],
    },
  };
}

describe("sensitivityAnalysis pure helpers", () => {
  it("computes one-sided increase detection rates with floor + threshold", () => {
    // base = [100, 120], regressed = [160, 110], floor = 50
    // Ordered pairs (total = 4):
    //   (100, 160): inc=+60 (>50 YES), rel=0.60 (>10/20/30/50 YES)
    //   (100, 110): inc=+10 (NO)
    //   (120, 160): inc=+40 (<=50 NO, even though rel=0.333)
    //   (120, 110): inc=-10 (decrease -> NOT counted!)
    // Result: 1/4 = 0.25 for ALL of 10%, 20%, 30%, 50%!
    const det = computeIncreaseDetectionRates([100, 120], [160, 110], 50);
    expect(det["10%"]).toEqual({ alarms: 1, pairs: 4, rate: 0.25 });
    expect(det["20%"]).toEqual({ alarms: 1, pairs: 4, rate: 0.25 });
    expect(det["30%"]).toEqual({ alarms: 1, pairs: 4, rate: 0.25 });
    expect(det["50%"]).toEqual({ alarms: 1, pairs: 4, rate: 0.25 });
  });

  it("counts ONLY increases in base-vs-base false-alarm rates", () => {
    // base = [100, 200], floor = 50
    // Ordered pairs (i != j, total = 2):
    //   (100, 200): inc=+100 (>50 YES), rel=1.00 (>10/20/30/50 YES)
    //   (200, 100): inc=-100 (decrease -> NOT counted!)
    // Result: 1/2 = 0.50 (NOT 1.00!)
    const fa = computeBaseIncreaseFalseAlarmRates([100, 200], 50);
    expect(fa["10%"]).toEqual({ alarms: 1, pairs: 2, rate: 0.5 });
    expect(fa["50%"]).toEqual({ alarms: 1, pairs: 2, rate: 0.5 });
  });

  it("analyzes condition medians, abs/pct increases, and renders markdown", () => {
    const baseRuns = [
      makeRun("run-01", 1000, 500, 20),
      makeRun("run-02", 1000, 500, 20),
    ];
    const payloadRuns = [
      makeRun("run-01", 1400, 500, 20),
      makeRun("run-02", null, null, null, 1), // failed run kept in count
    ];
    const taskRuns = [makeRun("run-01", 1000, 620, 20)];
    const clickRuns = [makeRun("run-01", 1000, 500, 120)];

    const cond = analyzeSensitivityCondition("c1-rate-latency", baseRuns, {
      payload: payloadRuns,
      task: taskRuns,
      click: clickRuns,
    });

    const payload = cond.variants.find((v) => v.variant === "payload")!;
    expect(payload.totalRuns).toBe(2);
    expect(payload.nonzeroExitRuns).toBe(1);
    expect(payload.insufficientValidPassRuns).toBe(1);

    const payloadLcp = payload.metrics.find((m) => m.metric === "lcpMs")!;
    expect(payloadLcp.baseMedian).toBe(1000);
    expect(payloadLcp.variantMedian).toBe(1400);
    expect(payloadLcp.medianAbsIncrease).toBe(400);
    expect(payloadLcp.medianPctIncrease).toBe(40);
    expect(payloadLcp.detectionRates["30%"]).toEqual({ alarms: 2, pairs: 2, rate: 1 });
    expect(payloadLcp.detectionRates["50%"]).toEqual({ alarms: 0, pairs: 2, rate: 0 });
    expect(payloadLcp.baseFalseAlarmRates["10%"]).toEqual({ alarms: 0, pairs: 2, rate: 0 });

    const taskTbt = cond.variants
      .find((v) => v.variant === "task")!
      .metrics.find((m) => m.metric === "tbtMs")!;
    expect(taskTbt.medianAbsIncrease).toBe(120);
    expect(taskTbt.medianPctIncrease).toBe(24);
    expect(taskTbt.detectionRates["20%"]).toEqual({ alarms: 2, pairs: 2, rate: 1 });
    expect(taskTbt.detectionRates["30%"]).toEqual({ alarms: 0, pairs: 2, rate: 0 });

    const clickAdd = cond.variants
      .find((v) => v.variant === "click")!
      .metrics.find((m) => m.metric === "clickToPaintMs.add-to-cart")!;
    expect(clickAdd.medianAbsIncrease).toBe(100);
    expect(clickAdd.medianPctIncrease).toBe(500);
    expect(clickAdd.detectionRates["50%"]).toEqual({ alarms: 2, pairs: 2, rate: 1 });

    const md = formatSensitivityMarkdown({
      generatedAt: "2026-12-26T00:00:00Z",
      thresholds: [0.1, 0.2, 0.3, 0.5],
      conditions: [cond],
    });
    expect(md).toContain("## Condition: `c1-rate-latency`");
    expect(md).toContain("+400.00");
    expect(md).toContain("+40.0%");
    expect(md).toContain("100.0% / 0.0%");
  });
});
