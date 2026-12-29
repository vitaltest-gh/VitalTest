import { describe, expect, it } from "vitest";
import { EXACT_PERMUTATION_MAX_N, mannWhitneyU } from "./separation.js";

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

  it("COR-01: raises EXACT_PERMUTATION_MAX_N above 20 using integer DP", () => {
    expect(EXACT_PERMUTATION_MAX_N).toBeGreaterThanOrEqual(30);
    const base = Array.from({ length: 15 }, (_, i) => (i < 10 ? 1 : 2));
    const head = Array.from({ length: 15 }, (_, i) => (i < 10 ? 2 : 3));
    const start = performance.now();
    const res = mannWhitneyU(base, head);
    const elapsedMs = performance.now() - start;
    expect(res.method).toBe("exact");
    expect(elapsedMs).toBeLessThan(100);
  });

  it("M16: uses 0.5 continuity correction in the normal approximation branch", () => {
    // Choose nBase = nHead > EXACT_PERMUTATION_MAX_N / 2 (21 vs 21, N = 42 > 40).
    // Hand-chosen moderate separation with NO ties so p is near alpha (~0.044)
    // and removing the 0.5 continuity correction changes p by ~0.0013 (> 0.0005).
    const n = Math.floor(EXACT_PERMUTATION_MAX_N / 2) + 1;
    // base: 1..15, 22..27? Even cleaner: swap tail/head with exact U=140.
    // Sorted base ranks for [1..13, 19..26] vs head [14..18, 27..42]:
    // rBase = 13*14/2 + (19+26)*8/2 = 91 + 180 = 271 -> uBase = 271 - 21*22/2 = 271 - 231 = 40 (too small).
    // For rBase = 371 -> uBase = 140 (meanU = 220.5, |diff| = 80.5).
    const base: number[] = [];
    const head: number[] = [];
    // Interleave ranks directly: start with base = [1, 3, 5, ..., 41], then shift 160/2 = 80 downward.
    // Simple exact construction: base gets first 8 ranks (1..8, sum=36), then ranks 15..27 (13 ranks, sum=273 -> 309), etc.
    // Even simpler: compute ranks deterministically for uBase = 140 (sum = 371).
    // 1..7 (sum 28) + 12..18 (sum 105, tot 133) + 27..32 (sum 177, tot 310) + 61? Keep within 1..42:
    // Use base at ranks [1..6 (21), 10..15 (75), 20..24 (110), 30..31 (61)... wait]
    // With alternating offset: for k = 0..20, put base at 2*k+1 (rBase = 21*21 = 441, uBase = 210),
    // and shift positions so base loses 70 rank units -> rBase = 371, uBase = 140.
    const targetSum = n * (n + 1) / 2 + 140; // 371 for n=21
    const baseSet = new Set<number>();
    for (let i = 0; i < n; i += 1) baseSet.add(i + 1); // sum = 231
    let rem = targetSum - (n * (n + 1)) / 2; // 140
    for (let p = n; p >= 1 && rem > 0; p -= 1) {
      const maxPos = n + p; // 42, 41, ...
      const gain = maxPos - p; // 21
      if (gain <= rem) {
        baseSet.delete(p);
        baseSet.add(maxPos);
        rem -= gain;
      } else {
        baseSet.delete(p);
        baseSet.add(p + rem);
        rem = 0;
      }
    }
    for (let r = 1; r <= 2 * n; r += 1) {
      if (baseSet.has(r)) base.push(r);
      else head.push(r);
    }
    const res = mannWhitneyU(base, head);
    expect(res.method).toBe("normal");
    expect(res.uBase).toBe(140);
    // meanU = 220.5, var = 21*21*43/12 = 1580.25, sd = 39.7523584206
    // z_cc = (80.5 - 0.5) / sd = 2.01245922 -> two-sided p = 0.044171
    // z_nocc = 80.5 / sd = 2.02503708 -> two-sided p = 0.042864
    expect(res.pValue).toBeCloseTo(0.044171, 4);
    expect(Math.abs(res.pValue! - 0.042864)).toBeGreaterThan(0.001);
  });

  it("uses tie-corrected normal approximation when nBase + nHead > EXACT_PERMUTATION_MAX_N", () => {
    const n = Math.floor(EXACT_PERMUTATION_MAX_N / 2) + 2;
    const base = Array.from({ length: n }, (_, i) => i + 1);
    const head = Array.from({ length: n }, (_, i) => i + 101);
    const res = mannWhitneyU(base, head);
    expect(res.method).toBe("normal");
    expect(res.uStat).toBe(0);
    expect(res.pValue).not.toBeNull();
    expect(res.pValue!).toBeLessThan(0.001);

    const tied = Array.from({ length: n }, () => 42);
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
