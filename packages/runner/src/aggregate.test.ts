import { describe, expect, it } from "vitest";
import { aggregateMetric, UNSTABLE_CV_THRESHOLD } from "./aggregate.js";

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
    const result = aggregateMetric("lcpMs", [400, 100, 300, 200]);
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
});
