import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PresetSchema } from "@vitaltest/presets";
import { describe, expect, it } from "vitest";
import {
  analyzeConditionRuns,
  computeFalseAlarmRates,
  formatFlakeMarkdown,
  quantileLinear,
  type FlakeRunRecord,
} from "./flakeAnalysis.js";

function makeRun(
  runId: string,
  lcp: number | null,
  exitCode: number,
  passFlags: boolean[],
  insufficient = false
): FlakeRunRecord {
  return {
    runId,
    exitCode,
    results: {
      passCount: 3,
      validPassCount: passFlags.filter(Boolean).length,
      insufficientValidPasses: insufficient,
      metrics: {
        lcpMs: { median: lcp },
        fcpMs: { median: lcp === null ? null : lcp - 10 },
        tbtMs: { median: 0 },
        totalTransferredKb: { median: 100 },
        jsHeapPeakMb: { median: 2 },
        clickToPaintMs: {
          search: { median: 20 },
          "add-to-cart": { median: 10 },
        },
      },
      passes: passFlags.map((verified) => ({
        cpuThrottle: { cpuThrottleVerified: verified },
      })),
    },
  };
}

describe("flakeAnalysis pure helpers", () => {
  it("validates all fixtures/presets/flake/*.json against PresetSchema", () => {
    const dir = resolve(import.meta.dirname, "../../../fixtures/presets/flake");
    const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    expect(files).toEqual([
      "c1-rate-latency.json",
      "c2-jitter.json",
      "c3-loss-0-5.json",
      "c4-loss-1.json",
      "c5-loss-3.json",
    ]);
    for (const file of files) {
      const raw = JSON.parse(readFileSync(join(dir, file), "utf8")) as unknown;
      const parsed = PresetSchema.parse(raw);
      expect(parsed.provenance.verified).toBe(false);
      expect(parsed.network.downloadKbps).toBe(4087);
      expect(parsed.network.uploadKbps).toBe(802);
      expect(parsed.device).toEqual({ cpuSlowdown: 4, memoryMb: 2048, cpus: 2 });
    }
  });

  it("matches hand-computed stats and ordered-pair false-alarm rates", () => {
    // LCP run medians: [100, 120, 200] + 1 null run (insufficient valid passes, exit=1)
    // Hand calculations on [100, 120, 200]:
    //   mean   = 420 / 3 = 140
    //   median = 120
    //   var    = ((100-140)^2 + (120-140)^2 + (200-140)^2) / 3 = (1600 + 400 + 3600) / 3 = 5600 / 3
    //   stdev  = sqrt(5600 / 3) = 43.204937989... -> 43.2049
    //   cv     = 43.204937989... / 140 = 0.3086067... -> 0.3086
    //   P10    = pos 0.2 -> 100 + 0.2*(120-100) = 104
    //   P90    = pos 1.8 -> 120 + 0.8*(200-120) = 184
    //   (P90 - P10) / median = (184 - 104) / 120 = 80 / 120 = 0.6667
    //
    // Ordered pairs (i != j), total = 6:
    //   (100,120): 20/100 = 0.20   (>0.10 YES, >0.20 NO)
    //   (100,200): 100/100 = 1.00  (>0.10, >0.20, >0.30, >0.50 YES)
    //   (120,100): 20/120 = 0.1667 (>0.10 YES)
    //   (120,200): 80/120 = 0.6667 (>0.10, >0.20, >0.30, >0.50 YES)
    //   (200,100): 100/200 = 0.50  (>0.10, >0.20, >0.30 YES, >0.50 NO)
    //   (200,120): 80/200 = 0.40   (>0.10, >0.20, >0.30 YES)
    // False-alarm counts / 6:
    //   >10%: 6/6 = 1.0000
    //   >20%: 4/6 = 0.6667
    //   >30%: 4/6 = 0.6667
    //   >50%: 2/6 = 0.3333
    const runs = [
      makeRun("run-01", 100, 0, [true, true, true]),
      makeRun("run-02", 120, 0, [true, false, true, true]),
      makeRun("run-03", 200, 0, [true, true, true]),
      makeRun("run-04", null, 1, [false, false, false], true),
    ];

    const cond = analyzeConditionRuns("synthetic", runs);
    expect(cond.totalRuns).toBe(4);
    expect(cond.runsWithResults).toBe(4);
    expect(cond.nonzeroExitRuns).toBe(1);
    expect(cond.insufficientValidPassRuns).toBe(1);
    // Total attempts = 3 + 4 + 3 + 3 = 13; invalid throttle attempts = 1 + 3 = 4
    expect(cond.totalAttempts).toBe(13);
    expect(cond.invalidThrottleAttempts).toBe(4);
    expect(cond.invalidThrottleShare).toBe(Number((4 / 13).toFixed(4)));
    expect(cond.meanAttemptsPerRun).toBe(Number((13 / 4).toFixed(4)));

    const lcp = cond.metrics.find((m) => m.metric === "lcpMs")!;
    expect(lcp.n).toBe(3);
    expect(lcp.validRunRate).toBe(0.75);
    expect(lcp.mean).toBe(140);
    expect(lcp.median).toBe(120);
    expect(lcp.stdev).toBe(43.2049);
    expect(lcp.cv).toBe(0.3086);
    expect(lcp.min).toBe(100);
    expect(lcp.max).toBe(200);
    expect(lcp.relRangeP90P10).toBe(0.6667);

    expect(lcp.falseAlarmRates["10%"]).toEqual({ alarms: 6, pairs: 6, rate: 1 });
    expect(lcp.falseAlarmRates["20%"]).toEqual({ alarms: 4, pairs: 6, rate: 0.6667 });
    expect(lcp.falseAlarmRates["30%"]).toEqual({ alarms: 4, pairs: 6, rate: 0.6667 });
    expect(lcp.falseAlarmRates["50%"]).toEqual({ alarms: 2, pairs: 6, rate: 0.3333 });

    const md = formatFlakeMarkdown({
      generatedAt: "2026-12-25T00:00:00Z",
      thresholds: [0.1, 0.2, 0.3, 0.5],
      conditions: [cond],
    });
    expect(md).toContain("## Condition: `synthetic`");
    expect(md).toContain("66.7%");
    expect(md).toContain("30.8%");
    expect(md).toContain("0.309");
  });

  it("excludes zero-baseline ordered pairs from false-alarm rate denominator", () => {
    expect(quantileLinear([0, 0, 10], 0.5)).toBe(0);
    const rates = computeFalseAlarmRates([0, 10], [0.1]);
    // Only (10, 0) has non-zero m_i; |0 - 10| / 10 = 1.0 > 0.1
    expect(rates["10%"]).toEqual({ alarms: 1, pairs: 1, rate: 1 });
  });
});
