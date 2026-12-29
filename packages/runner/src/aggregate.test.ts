import { describe, expect, it } from "vitest";
import {
  aggregateMetric,
  UNSTABLE_CV_THRESHOLD,
  UNSTABLE_MIN_SPREAD_KB,
  UNSTABLE_MIN_SPREAD_MB,
  UNSTABLE_MIN_SPREAD_MS,
} from "./aggregate.js";

describe("aggregateMetric", () => {
  it("handles a single pass", () => {
    const result = aggregateMetric("lcpMs", [1234]);
    expect(result.median).toBe(1234);
    expect(result.min).toBe(1234);
    expect(result.max).toBe(1234);
    expect(result.mean).toBe(1234);
    expect(result.stdev).toBe(0);
    expect(result.cv).toBe(0);
    expect(result.nullCount).toBe(0);
    expect(result.unstable).toBe(false);
    expect(result.values).toEqual([1234]);
  });

  it("handles an even count of observations", () => {
    const result = aggregateMetric("lcpMs", [400, 100, 300, 200], {
      minSpread: UNSTABLE_MIN_SPREAD_MS,
    });
    expect(result.median).toBe(250);
    expect(result.min).toBe(100);
    expect(result.max).toBe(400);
    expect(result.mean).toBe(250);
    expect(result.stdev).toBeCloseTo(111.8034, 4);
    expect(result.cv).toBeCloseTo(111.8034 / 250, 4);
    expect(result.unstable).toBe(true);
    expect(result.cv).toBeGreaterThan(UNSTABLE_CV_THRESHOLD);
  });

  it("excludes nulls, counts them, and emits a warning", () => {
    const result = aggregateMetric("click", [100, null, 110]);
    expect(result.nullCount).toBe(1);
    expect(result.values).toEqual([100, null, 110]);
    expect(result.median).toBe(105);
    expect(result.min).toBe(100);
    expect(result.max).toBe(110);
    expect(result.mean).toBe(105);
    expect(result.unstable).toBe(false);
    expect(result.warnings.some((w) => w.includes("1 of 3"))).toBe(true);
  });

  it("handles all-null input gracefully", () => {
    const result = aggregateMetric("click", [null, null]);
    expect(result.median).toBeNull();
    expect(result.min).toBeNull();
    expect(result.max).toBeNull();
    expect(result.mean).toBeNull();
    expect(result.stdev).toBeNull();
    expect(result.cv).toBeNull();
    expect(result.nullCount).toBe(2);
    expect(result.unstable).toBe(false);
    expect(result.warnings.length).toBe(1);
  });

  it("handles zero mean without dividing by zero", () => {
    const result = aggregateMetric("tbtMs", [0, 0, 0]);
    expect(result.median).toBe(0);
    expect(result.mean).toBe(0);
    expect(result.stdev).toBe(0);
    expect(result.cv).toBeNull();
    expect(result.unstable).toBe(false);
  });

  it("does not flag unstable when CV exceeds threshold but spread is at or below the floor", () => {
    const click = aggregateMetric("clickToPaintMs.add-to-cart", [16, 22, 28], {
      minSpread: UNSTABLE_MIN_SPREAD_MS,
    });
    expect(click.cv).toBeGreaterThan(UNSTABLE_CV_THRESHOLD);
    expect(click.max! - click.min!).toBe(12);
    expect(click.unstable).toBe(false);
    expect(click.warnings).toEqual([]);

    const atFloor = aggregateMetric("lcpMs", [100, 125, 150], {
      minSpread: UNSTABLE_MIN_SPREAD_MS,
    });
    expect(atFloor.cv).toBeGreaterThan(UNSTABLE_CV_THRESHOLD);
    expect(atFloor.max! - atFloor.min!).toBe(UNSTABLE_MIN_SPREAD_MS);
    expect(atFloor.unstable).toBe(false);

    const aboveFloor = aggregateMetric("lcpMs", [100, 125, 151], {
      minSpread: UNSTABLE_MIN_SPREAD_MS,
    });
    expect(aboveFloor.cv).toBeGreaterThan(UNSTABLE_CV_THRESHOLD);
    expect(aboveFloor.unstable).toBe(true);
    expect(aboveFloor.warnings.some((w) => w.includes("spread="))).toBe(true);

    const kbSubFloor = aggregateMetric("totalTransferredKb", [1, 1.5, 2], {
      minSpread: UNSTABLE_MIN_SPREAD_KB,
    });
    expect(kbSubFloor.cv).toBeGreaterThan(UNSTABLE_CV_THRESHOLD);
    expect(kbSubFloor.unstable).toBe(false);

    const mbSubFloor = aggregateMetric("jsHeapPeakMb", [0.8, 1.0, 1.2], {
      minSpread: UNSTABLE_MIN_SPREAD_MB,
    });
    expect(mbSubFloor.cv).toBeGreaterThan(UNSTABLE_CV_THRESHOLD);
    expect(mbSubFloor.unstable).toBe(false);
  });

  it("COR-03: excludes NaN and Infinity, counts non-finite values, and warns", () => {
    const result = aggregateMetric("lcpMs", [100, Number.NaN, Number.POSITIVE_INFINITY, 200]);
    expect(result.nonFiniteCount).toBe(2);
    expect(result.median).toBe(150);
    expect(result.min).toBe(100);
    expect(result.max).toBe(200);
    expect(result.warnings.some((w) => /non-finite/i.test(w))).toBe(true);

    const allBad = aggregateMetric("lcpMs", [Number.NaN, Number.NEGATIVE_INFINITY]);
    expect(allBad.nonFiniteCount).toBe(2);
    expect(allBad.median).toBeNull();
  });
});
