/**
 * Two-sided rank-based Mann-Whitney U test on midranks (pure, zero dependencies).
 *
 * Tie handling:
 * - For `nBase + nHead <= 40`, computes the EXACT conditional permutation p-value
 *   over all C(N, nBase) assignments of the observed pooled midranks. Because every
 *   midrank is either an integer or half-integer, multiplying midranks by 2 gives
 *   exact integers and lets dynamic programming count exact subset-sum frequencies
 *   with zero floating-point error (including arbitrary ties). Benchmarked on Linux VM:
 *   N=40 (20v20) completes in ~11.6 ms (no ties) / ~0.9 ms (2-way ties).
 * - For `nBase + nHead > 40`, uses the continuity-corrected normal approximation
 *   with the standard tie-correction variance term:
 *     var(U) = (n1 * n2 / 12) * ((N + 1) - sum(t_k^3 - t_k) / (N * (N - 1))).
 *   If all pooled values are identical (var === 0), returns p = 1.
 */

export const EXACT_PERMUTATION_MAX_N = 40;

export interface MannWhitneyResult {
  nBase: number;
  nHead: number;
  uBase: number | null;
  uHead: number | null;
  uStat: number | null;
  pValue: number | null;
  method: "exact" | "normal" | "insufficient";
}

/**
 * Standard complementary error function approximation (Abramowitz & Stegun 7.1.26,
 * max error < 1.5e-7).
 */
function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const ans =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t *
                      (-0.18628806 +
                        t *
                          (0.27886807 +
                            t *
                              (-1.13520398 +
                                t *
                                  (1.48851587 +
                                    t * (-0.82215223 + t * 0.17087277))))))))
    );
  return x >= 0 ? ans : 2 - ans;
}

function exactConditionalPValue(
  doubleMidranks: readonly number[],
  nBase: number,
  observedDoubleRankSum: number
): number {
  const nTotal = doubleMidranks.length;
  // Total of doubled midranks = N * (N + 1), so mean subset sum for size nBase is nBase * (N + 1).
  const meanDoubleSum = nBase * (nTotal + 1);
  const observedDist = Math.abs(observedDoubleRankSum - meanDoubleSum);

  // Use DP over smaller side to minimize state space.
  const k = Math.min(nBase, nTotal - nBase);
  const totalDoubleSum = doubleMidranks.reduce((a, b) => a + b, 0);
  const dp: Array<Map<number, number>> = Array.from(
    { length: k + 1 },
    () => new Map<number, number>()
  );
  dp[0]!.set(0, 1);

  for (const w of doubleMidranks) {
    for (let count = k; count >= 1; count -= 1) {
      const prevMap = dp[count - 1]!;
      const curMap = dp[count]!;
      for (const [sum, freq] of prevMap) {
        const nextSum = sum + w;
        curMap.set(nextSum, (curMap.get(nextSum) ?? 0) + freq);
      }
    }
  }

  let totalSubsets = 0;
  let extremeSubsets = 0;
  for (const [subsetSum, freq] of dp[k]!) {
    totalSubsets += freq;
    const baseSum = k === nBase ? subsetSum : totalDoubleSum - subsetSum;
    if (Math.abs(baseSum - meanDoubleSum) >= observedDist) {
      extremeSubsets += freq;
    }
  }

  if (totalSubsets === 0) return 1;
  return Math.min(1, extremeSubsets / totalSubsets);
}

export function mannWhitneyU(
  baseRaw: readonly (number | null)[],
  headRaw: readonly (number | null)[]
): MannWhitneyResult {
  const base = baseRaw.filter((v): v is number => v !== null && Number.isFinite(v));
  const head = headRaw.filter((v): v is number => v !== null && Number.isFinite(v));
  const nBase = base.length;
  const nHead = head.length;

  if (nBase === 0 || nHead === 0) {
    return {
      nBase,
      nHead,
      uBase: null,
      uHead: null,
      uStat: null,
      pValue: null,
      method: "insufficient",
    };
  }

  const pooled: Array<{ value: number; isBase: boolean }> = [
    ...base.map((value) => ({ value, isBase: true })),
    ...head.map((value) => ({ value, isBase: false })),
  ].sort((a, b) => a.value - b.value);

  const nTotal = pooled.length;
  const doubleMidranks: number[] = new Array(nTotal);
  const tieSizes: number[] = [];
  let observedDoubleRankSum = 0;

  let i = 0;
  while (i < nTotal) {
    let j = i;
    while (j + 1 < nTotal && pooled[j + 1]!.value === pooled[i]!.value) {
      j += 1;
    }
    const tieCount = j - i + 1;
    if (tieCount > 1) {
      tieSizes.push(tieCount);
    }
    // 1-based positions i+1..j+1 -> doubled midrank = (i + 1) + (j + 1) = i + j + 2 (always exact integer!).
    const doubleMidrank = i + j + 2;
    for (let idx = i; idx <= j; idx += 1) {
      doubleMidranks[idx] = doubleMidrank;
      if (pooled[idx]!.isBase) {
        observedDoubleRankSum += doubleMidrank;
      }
    }
    i = j + 1;
  }

  const rBase = observedDoubleRankSum / 2;
  const uBase = rBase - (nBase * (nBase + 1)) / 2;
  const uHead = nBase * nHead - uBase;
  const uStat = Math.min(uBase, uHead);

  if (nTotal <= EXACT_PERMUTATION_MAX_N) {
    const pValue = exactConditionalPValue(
      doubleMidranks,
      nBase,
      observedDoubleRankSum
    );
    return {
      nBase,
      nHead,
      uBase,
      uHead,
      uStat,
      pValue,
      method: "exact",
    };
  }

  const tieCorrection = tieSizes.reduce(
    (sum, t) => sum + (t * t * t - t),
    0
  );
  const variance =
    ((nBase * nHead) / 12) *
    (nTotal + 1 - tieCorrection / (nTotal * (nTotal - 1)));
  if (variance <= 0) {
    return {
      nBase,
      nHead,
      uBase,
      uHead,
      uStat,
      pValue: 1,
      method: "normal",
    };
  }

  const meanU = (nBase * nHead) / 2;
  const diff = Math.max(0, Math.abs(uBase - meanU) - 0.5);
  const z = diff / Math.sqrt(variance);
  const pValue = Math.min(1, Math.max(0, erfc(z / Math.SQRT2)));

  return {
    nBase,
    nHead,
    uBase,
    uHead,
    uStat,
    pValue,
    method: "normal",
  };
}
