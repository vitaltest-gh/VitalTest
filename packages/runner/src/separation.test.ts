import { describe, expect, it } from "vitest";
import { mannWhitneyU } from "./separation.js";

describe("mannWhitneyU (two-sided midrank test)", () => {
  it("computes [1,2,3] vs [4,5,6] -> p = 0.1 exactly", () => {
    const res = mannWhitneyU([1, 2, 3], [4, 5, 6]);
    expect(res.method).toBe("exact");
    expect(res.uBase).toBe(0);
    expect(res.uHead).toBe(9);
    expect(res.pValue).toBeCloseTo(0.1, 12);
  });

  it("computes 6 vs 6 perfectly separated -> p = 2/924 exactly", () => {
    const res = mannWhitneyU(
      [10, 11, 12, 13, 14, 15],
      [20, 21, 22, 23, 24, 25]
    );
    expect(res.method).toBe("exact");
    expect(res.uStat).toBe(0);
    expect(res.pValue).toBeCloseTo(2 / 924, 12);
  });

  it("computes identical groups -> p = 1 exactly", () => {
    const res = mannWhitneyU([5, 5, 5, 5], [5, 5, 5, 5]);
    expect(res.method).toBe("exact");
    expect(res.pValue).toBe(1);
  });

  it("computes tie case [1,2,2] vs [2,3] by hand -> p = 6/10 = 0.6 exactly", () => {
    // Pooled sorted: [1, 2, 2, 2, 3] -> midranks: [1, 3, 3, 3, 5]
    // C(5,3) = 10 subsets; mean base rank sum = 9; obs base = 1+3+3 = 7 (|diff|=2)
    // Extreme subsets: 3x{1,2,2} (sum=7) and 3x{2,2,3} (sum=11) -> 6/10 = 0.6
    const res = mannWhitneyU([1, 2, 2], [2, 3]);
    expect(res.method).toBe("exact");
    expect(res.pValue).toBeCloseTo(0.6, 12);
  });

  it("handles unequal sizes [1,2] vs [3,4,5] -> p = 2/10 = 0.2 exactly", () => {
    const res = mannWhitneyU([1, 2], [3, 4, 5]);
    expect(res.method).toBe("exact");
    expect(res.nBase).toBe(2);
    expect(res.nHead).toBe(3);
    expect(res.pValue).toBeCloseTo(0.2, 12);
  });

  it("uses tie-corrected normal approximation when nBase + nHead > 20", () => {
    const base = Array.from({ length: 12 }, (_, i) => i + 1);
    const head = Array.from({ length: 12 }, (_, i) => i + 101);
    const res = mannWhitneyU(base, head);
    expect(res.method).toBe("normal");
    expect(res.uStat).toBe(0);
    expect(res.pValue).not.toBeNull();
    expect(res.pValue!).toBeLessThan(0.001);

    const tied = Array.from({ length: 12 }, () => 42);
    const tiedRes = mannWhitneyU(tied, tied);
    expect(tiedRes.method).toBe("normal");
    expect(tiedRes.pValue).toBe(1);
  });

  it("returns insufficient when either side is empty", () => {
    expect(mannWhitneyU([], [1, 2, 3])).toMatchObject({
      method: "insufficient",
      pValue: null,
    });
  });
});
