/**
 * Initial guess for flagging high pass-to-pass spread (cv = stdev / mean).
 * Tune this once real flakiness harness data is collected in Step 1.5.
 */
export const UNSTABLE_CV_THRESHOLD = 0.15;

export interface AggregatedMetric {
  median: number | null;
  min: number | null;
  max: number | null;
  mean: number | null;
  stdev: number | null;
  cv: number | null;
  values: (number | null)[];
  nullCount: number;
  unstable: boolean;
  warnings: string[];
}

/**
 * Pure aggregation across passes for a single metric.
 * - Excludes null values from statistics, counts them, and records a warning.
 * - Uses population standard deviation over the non-null observations.
 * - Sets cv to null (and unstable to false) when mean is 0.
 */
export function aggregateMetric(
  label: string,
  values: readonly (number | null)[],
  unstableThreshold: number = UNSTABLE_CV_THRESHOLD
): AggregatedMetric {
  const warnings: string[] = [];
  const valid: number[] = [];
  let nullCount = 0;

  for (const value of values) {
    if (value === null) {
      nullCount += 1;
    } else {
      valid.push(value);
    }
  }

  if (nullCount > 0) {
    warnings.push(
      `${label}: ${nullCount} of ${values.length} pass(es) recorded null and were excluded from aggregation`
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
  const unstable = cv !== null && cv > unstableThreshold;

  if (unstable) {
    warnings.push(
      `${label}: high variance (cv=${cv.toFixed(3)} > ${unstableThreshold})`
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
    unstable,
    warnings,
  };
}
