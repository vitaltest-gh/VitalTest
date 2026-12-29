/**
 * Initial guess for flagging high pass-to-pass spread (cv = stdev / mean).
 * Tune this once real flakiness harness data is collected in Step 1.5.
 */
export const UNSTABLE_CV_THRESHOLD = 0.15;

/**
 * Initial guesses for the minimum absolute spread (max - min) required before
 * flagging a metric as unstable. Prevents tiny metrics (e.g. ~22 ms click-to-paint
 * varying by a few ms across vsync ticks) from being marked unstable purely on
 * relative CV. Tune these from real flakiness harness data in Step 1.5.
 */
export const UNSTABLE_MIN_SPREAD_MS = 50;
export const UNSTABLE_MIN_SPREAD_KB = 5;
export const UNSTABLE_MIN_SPREAD_MB = 0.5;

export interface AggregateOptions {
  cvThreshold?: number;
  minSpread?: number;
}

export interface AggregatedMetric {
  median: number | null;
  min: number | null;
  max: number | null;
  mean: number | null;
  stdev: number | null;
  cv: number | null;
  values: (number | null)[];
  nullCount: number;
  nonFiniteCount?: number;
  unstable: boolean;
  warnings: string[];
}

/**
 * Pure aggregation across passes for a single metric.
 * - Excludes null values from statistics, counts them, and records a warning.
 * - Uses population standard deviation over the non-null observations.
 * - Sets cv to null (and unstable to false) when mean is 0.
 * - Flags `unstable` only when `cv > cvThreshold` AND `(max - min) > minSpread`.
 */
export function aggregateMetric(
  label: string,
  values: readonly (number | null)[],
  options: AggregateOptions = {}
): AggregatedMetric {
  const cvThreshold = options.cvThreshold ?? UNSTABLE_CV_THRESHOLD;
  const minSpread = options.minSpread ?? 0;
  const warnings: string[] = [];
  const valid: number[] = [];
  let nullCount = 0;
  let nonFiniteCount = 0;

  for (const value of values) {
    if (value === null) {
      nullCount += 1;
    } else if (!Number.isFinite(value)) {
      nonFiniteCount += 1;
    } else {
      valid.push(value);
    }
  }

  if (nullCount > 0) {
    warnings.push(
      `${label}: ${nullCount} of ${values.length} pass(es) recorded null and were excluded from aggregation`
    );
  }
  if (nonFiniteCount > 0) {
    warnings.push(
      `${label}: ${nonFiniteCount} of ${values.length} pass(es) recorded non-finite value(s) (NaN/Infinity) and were excluded from aggregation`
    );
  }

  if (valid.length === 0) {
    return {
      median: null,
      min: null,
      max: null,
      mean: null,
      stdev: null,
      cv: null,
      values: [...values],
      nullCount,
      nonFiniteCount,
      unstable: false,
      warnings,
    };
  }

  const sorted = [...valid].sort((a, b) => a - b);
  const count = sorted.length;
  const min = sorted[0]!;
  const max = sorted[count - 1]!;
  const mid = Math.floor(count / 2);
  const median =
    count % 2 === 1
      ? sorted[mid]!
      : (sorted[mid - 1]! + sorted[mid]!) / 2;

  const mean = valid.reduce((sum, x) => sum + x, 0) / count;
  const variance =
    valid.reduce((sum, x) => sum + (x - mean) ** 2, 0) / count;
  const stdev = Math.sqrt(variance);

  const cv = mean === 0 ? null : stdev / Math.abs(mean);
  const spread = max - min;
  const unstable = cv !== null && cv > cvThreshold && spread > minSpread;

  if (unstable) {
    warnings.push(
      `${label}: high variance (cv=${cv.toFixed(3)} > ${cvThreshold}, spread=${spread.toFixed(1)} > ${minSpread})`
    );
  }

  return {
    median,
    min,
    max,
    mean,
    stdev,
    cv,
    values: [...values],
    nullCount,
    nonFiniteCount,
    unstable,
    warnings,
  };
}
