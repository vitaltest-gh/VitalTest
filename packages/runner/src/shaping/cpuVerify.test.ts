import { describe, expect, it } from "vitest";
import {
  computeEffectiveSlowdown,
  CPU_THROTTLE_PRE_POST_MAX_DIFF_RATIO,
  evaluateCpuThrottlePass,
  MAX_CPU_THROTTLE_RETRIES,
  measureInterleavedBaseline,
  medianValue,
  shouldExitNonZero,
} from "./cpuVerify.js";

describe("cpuVerify pure helpers", () => {
  it("computes median and effective slowdown safely", () => {
    expect(medianValue([])).toBeNull();
    expect(medianValue([30, 10, 20])).toBe(20);
    expect(medianValue([10, 20, 30, 40])).toBe(25);

    expect(computeEffectiveSlowdown(80, 20)).toBe(4);
    expect(computeEffectiveSlowdown(66, 20)).toBe(3.3);
    expect(computeEffectiveSlowdown(null, 20)).toBeNull();
    expect(computeEffectiveSlowdown(80, 0)).toBeNull();
    expect(computeEffectiveSlowdown(80, null)).toBeNull();
  });

  it("marks unthrottled passes (mode none or rate 1) verified", () => {
    const none = evaluateCpuThrottlePass({
      requestedRate: 4,
      shapingMethod: "none",
      baselineMs: null,
      preMs: null,
      postMs: null,
    });
    expect(none.requestedRate).toBe(1);
    expect(none.cpuThrottleVerified).toBe(true);
    expect(none.invalidReason).toBeNull();

    const rate1 = evaluateCpuThrottlePass({
      requestedRate: 1,
      shapingMethod: "netem",
      baselineMs: 20,
      preMs: 21,
      postMs: 20,
    });
    expect(rate1.cpuThrottleVerified).toBe(true);
    expect(rate1.preEffectiveSlowdown).toBe(1.05);
    expect(rate1.postEffectiveSlowdown).toBe(1);
  });

  it("accepts a pass when both pre and post are in [2.8x, 5.6x] and agree", () => {
    const res = evaluateCpuThrottlePass({
      requestedRate: 4,
      shapingMethod: "netem",
      baselineMs: 20,
      preMs: 70, // 3.5x
      postMs: 64, // 3.2x (diffRatio = 0.3/3.5 = 0.09)
    });
    expect(res.cpuThrottleVerified).toBe(true);
    expect(res.invalidReason).toBeNull();
    expect(res.preEffectiveSlowdown).toBe(3.5);
    expect(res.postEffectiveSlowdown).toBe(3.2);
  });

  it("rejects pre-flow or post-flow readings below band (e.g. near 1x)", () => {
    const preLow = evaluateCpuThrottlePass({
      requestedRate: 4,
      shapingMethod: "cdp-emulation",
      baselineMs: 20,
      preMs: 20, // 1.0x
      postMs: 70, // 3.5x
    });
    expect(preLow.cpuThrottleVerified).toBe(false);
    expect(preLow.invalidReason).toContain("Pre-flow effective CPU slowdown 1.00x");

    const postDrop = evaluateCpuThrottlePass({
      requestedRate: 4,
      shapingMethod: "netem",
      baselineMs: 20,
      preMs: 72, // 3.6x
      postMs: 21, // 1.05x
    });
    expect(postDrop.cpuThrottleVerified).toBe(false);
    expect(postDrop.invalidReason).toContain("Post-flow effective CPU slowdown 1.05x");
  });

  it("rejects readings above the high band", () => {
    const high = evaluateCpuThrottlePass({
      requestedRate: 4,
      shapingMethod: "cdp-emulation",
      baselineMs: 20,
      preMs: 120, // 6.0x > 5.6x
      postMs: 120,
    });
    expect(high.cpuThrottleVerified).toBe(false);
    expect(high.invalidReason).toContain("6.00x");
  });

  it("rejects passes when pre and post are both in band but disagree too much", () => {
    const disagree = evaluateCpuThrottlePass({
      requestedRate: 4,
      shapingMethod: "cdp-emulation",
      baselineMs: 20,
      preMs: 58, // 2.9x
      postMs: 108, // 5.4x -> diffRatio = 2.5/5.4 = 0.46 > 0.35
    });
    expect(disagree.cpuThrottleVerified).toBe(false);
    expect(disagree.invalidReason).toContain("disagreed");
    expect(disagree.invalidReason).toContain(String(CPU_THROTTLE_PRE_POST_MAX_DIFF_RATIO));
  });

  it("rejects passes when baseline or probe readings are missing", () => {
    const noBase = evaluateCpuThrottlePass({
      requestedRate: 4,
      shapingMethod: "netem",
      baselineMs: null,
      preMs: 70,
      postMs: 70,
    });
    expect(noBase.cpuThrottleVerified).toBe(false);
    expect(noBase.invalidReason).toContain("baseline missing");

    const noProbe = evaluateCpuThrottlePass({
      requestedRate: 4,
      shapingMethod: "netem",
      baselineMs: 20,
      preMs: 70,
      postMs: null,
    });
    expect(noProbe.cpuThrottleVerified).toBe(false);
    expect(noProbe.invalidReason).toContain("incomplete");
  });

  it("discards 1 warmup and returns median of 3 probes for interleaved baseline", async () => {
    const sequence = [120, 68, 64, 70]; // 120 ms warmup must be discarded
    let calls = 0;
    const baseline = await measureInterleavedBaseline(async () => {
      const value = sequence[calls]!;
      calls += 1;
      return value;
    }, 3);

    expect(calls).toBe(4);
    expect(baseline).toBe(68);
  });

  it("flags non-zero exit when insufficient valid passes remain", () => {
    expect(
      shouldExitNonZero({
        insufficientValidPasses: false,
        validPassCount: 3,
        passCount: 3,
        crashedPassCount: 0,
      })
    ).toBe(false);

    expect(
      shouldExitNonZero({
        insufficientValidPasses: true,
        validPassCount: 2,
        passCount: 3,
        crashedPassCount: 0,
      })
    ).toBe(true);

    expect(
      shouldExitNonZero({
        insufficientValidPasses: false,
        validPassCount: 2,
        passCount: 3,
        crashedPassCount: 0,
      })
    ).toBe(true);

    expect(
      shouldExitNonZero({
        insufficientValidPasses: false,
        validPassCount: 3,
        passCount: 3,
        crashedPassCount: 1,
      })
    ).toBe(true);
  });

  it("M14: pins MAX_CPU_THROTTLE_RETRIES to 5 (binomial justification)", () => {
    expect(MAX_CPU_THROTTLE_RETRIES).toBe(5);
  });

  it("COR-04: compares CPU slowdown band using unrounded ratio", () => {
    // 279.6 / 100 = 2.796x (< 2.8x bandLow), even though rounded to 2 decimals it is 2.80x.
    const justBelow = evaluateCpuThrottlePass({
      requestedRate: 4,
      shapingMethod: "netem",
      baselineMs: 100,
      preMs: 279.6,
      postMs: 400,
    });
    expect(justBelow.cpuThrottleVerified).toBe(false);
  });
});
