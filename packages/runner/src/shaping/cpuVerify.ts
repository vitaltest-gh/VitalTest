import type { Browser, Page } from "playwright";
import type { ShapingMethod } from "./cdp.js";

/**
 * Fixed iteration count for the in-page CPU verification probe.
 * Sized to ~66-69 ms unthrottled on this Linux VM (host-dependent; only the
 * throttled/unthrottled ratio against the interleaved baseline matters).
 */
export const CPU_PROBE_ITERATIONS = 4_000_000;
/** Number of unthrottled baseline runs (after 1 discarded warmup) for each pass's interleaved baseline median. */
export const CPU_PROBE_BASELINE_RUNS = 3;
/**
 * Tolerance band around the requested CPU throttling rate:
 * [rate * LOW_RATIO, rate * HIGH_RATIO] (at rate 4 -> [2.8x, 5.6x]).
 * Justified by Step 1.3b experiment data: working throttled trials clustered
 * in [2.8x, 4.55x] while dropped trials clustered near [0.86x, 1.2x].
 */
export const CPU_THROTTLE_TOLERANCE_LOW_RATIO = 0.7;
export const CPU_THROTTLE_TOLERANCE_HIGH_RATIO = 1.4;
/**
 * Maximum allowed relative disagreement between pre-flow (post-load) and post-flow
 * effective slowdown readings: |post - pre| / max(pre, post).
 * Justified by Step 1.3b c4 data: agreeing in-band pairs had diffRatio <= 0.30,
 * while mid-page throttling drops had diffRatio 0.57-0.74.
 */
export const CPU_THROTTLE_PRE_POST_MAX_DIFF_RATIO = 0.35;
/**
 * Hard cap on extra replacement retry passes when CPU throttling verification fails.
 * Binomial reasoning for 3 required valid passes in at most 3 + 5 = 8 attempts:
 *   - p = 0.60 (Docker c3 = 12/20): P(>= 3 valid) = 95.02%
 *   - p = 0.65 (host c1   = 13/20): P(>= 3 valid) = 97.47%
 *   - p = 0.80 (host c3   = 16/20): P(>= 3 valid) = 99.88%
 */
export const MAX_CPU_THROTTLE_RETRIES = 5;

export interface CpuThrottleInfo {
  requestedRate: number;
  baselineMs: number | null;
  preMs: number | null;
  postMs: number | null;
  preEffectiveSlowdown: number | null;
  postEffectiveSlowdown: number | null;
  cpuThrottleVerified: boolean;
  invalidReason: string | null;
}

export function medianValue(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function computeEffectiveSlowdown(
  measuredMs: number | null,
  baselineMs: number | null
): number | null {
  if (
    measuredMs === null ||
    baselineMs === null ||
    !Number.isFinite(measuredMs) ||
    !Number.isFinite(baselineMs) ||
    measuredMs < 0 ||
    baselineMs <= 0
  ) {
    return null;
  }
  return Number((measuredMs / baselineMs).toFixed(2));
}

export interface EvaluateCpuThrottleInput {
  requestedRate: number;
  shapingMethod: ShapingMethod;
  baselineMs: number | null;
  preMs: number | null;
  postMs: number | null;
  lowRatio?: number;
  highRatio?: number;
  maxDiffRatio?: number;
}

/**
 * Pure validator deciding whether a pass actually experienced the requested CPU throttling rate
 * both right after load (`preMs`) and after metrics collection (`postMs`).
 */
export function evaluateCpuThrottlePass(
  input: EvaluateCpuThrottleInput
): CpuThrottleInfo {
  const lowRatio = input.lowRatio ?? CPU_THROTTLE_TOLERANCE_LOW_RATIO;
  const highRatio = input.highRatio ?? CPU_THROTTLE_TOLERANCE_HIGH_RATIO;
  const maxDiffRatio =
    input.maxDiffRatio ?? CPU_THROTTLE_PRE_POST_MAX_DIFF_RATIO;

  const preEffectiveSlowdown = computeEffectiveSlowdown(
    input.preMs,
    input.baselineMs
  );
  const postEffectiveSlowdown = computeEffectiveSlowdown(
    input.postMs,
    input.baselineMs
  );

  // When no CPU throttling was requested or shaping is disabled, no slowdown band applies.
  if (input.shapingMethod === "none" || input.requestedRate <= 1) {
    return {
      requestedRate: input.shapingMethod === "none" ? 1 : input.requestedRate,
      baselineMs: input.baselineMs,
      preMs: input.preMs,
      postMs: input.postMs,
      preEffectiveSlowdown,
      postEffectiveSlowdown,
      cpuThrottleVerified: true,
      invalidReason: null,
    };
  }

  if (input.baselineMs === null || input.baselineMs <= 0) {
    return {
      requestedRate: input.requestedRate,
      baselineMs: input.baselineMs,
      preMs: input.preMs,
      postMs: input.postMs,
      preEffectiveSlowdown,
      postEffectiveSlowdown,
      cpuThrottleVerified: false,
      invalidReason: `CPU throttle verification baseline missing (requested ${input.requestedRate}x).`,
    };
  }

  if (preEffectiveSlowdown === null || postEffectiveSlowdown === null) {
    return {
      requestedRate: input.requestedRate,
      baselineMs: input.baselineMs,
      preMs: input.preMs,
      postMs: input.postMs,
      preEffectiveSlowdown,
      postEffectiveSlowdown,
      cpuThrottleVerified: false,
      invalidReason: `CPU throttle verification probe incomplete (pre=${preEffectiveSlowdown ?? "null"}, post=${postEffectiveSlowdown ?? "null"}, requested ${input.requestedRate}x).`,
    };
  }

  const preRatio =
    input.preMs !== null &&
    input.baselineMs !== null &&
    Number.isFinite(input.preMs) &&
    Number.isFinite(input.baselineMs) &&
    input.preMs >= 0 &&
    input.baselineMs > 0
      ? input.preMs / input.baselineMs
      : null;
  const postRatio =
    input.postMs !== null &&
    input.baselineMs !== null &&
    Number.isFinite(input.postMs) &&
    Number.isFinite(input.baselineMs) &&
    input.postMs >= 0 &&
    input.baselineMs > 0
      ? input.postMs / input.baselineMs
      : null;

  const bandLow = input.requestedRate * lowRatio;
  const bandHigh = input.requestedRate * highRatio;
  const bandLowLabel = Number(bandLow.toFixed(2));
  const bandHighLabel = Number(bandHigh.toFixed(2));

  if (preRatio === null || preRatio < bandLow || preRatio > bandHigh) {
    return {
      requestedRate: input.requestedRate,
      baselineMs: input.baselineMs,
      preMs: input.preMs,
      postMs: input.postMs,
      preEffectiveSlowdown,
      postEffectiveSlowdown,
      cpuThrottleVerified: false,
      invalidReason: `Pre-flow effective CPU slowdown ${(preRatio ?? preEffectiveSlowdown).toFixed(2)}x outside [${bandLowLabel}x, ${bandHighLabel}x] for requested ${input.requestedRate}x.`,
    };
  }

  if (postRatio === null || postRatio < bandLow || postRatio > bandHigh) {
    return {
      requestedRate: input.requestedRate,
      baselineMs: input.baselineMs,
      preMs: input.preMs,
      postMs: input.postMs,
      preEffectiveSlowdown,
      postEffectiveSlowdown,
      cpuThrottleVerified: false,
      invalidReason: `Post-flow effective CPU slowdown ${(postRatio ?? postEffectiveSlowdown).toFixed(2)}x outside [${bandLowLabel}x, ${bandHighLabel}x] for requested ${input.requestedRate}x.`,
    };
  }

  const maxReading = Math.max(preRatio, postRatio);
  const diffRatio =
    maxReading === 0
      ? 0
      : Math.abs(postRatio - preRatio) / maxReading;
  if (diffRatio > maxDiffRatio) {
    return {
      requestedRate: input.requestedRate,
      baselineMs: input.baselineMs,
      preMs: input.preMs,
      postMs: input.postMs,
      preEffectiveSlowdown,
      postEffectiveSlowdown,
      cpuThrottleVerified: false,
      invalidReason: `Pre/post effective CPU slowdown disagreed (pre=${preEffectiveSlowdown.toFixed(2)}x, post=${postEffectiveSlowdown.toFixed(2)}x, diffRatio=${diffRatio.toFixed(2)} > ${maxDiffRatio}).`,
    };
  }

  return {
    requestedRate: input.requestedRate,
    baselineMs: input.baselineMs,
    preMs: input.preMs,
    postMs: input.postMs,
    preEffectiveSlowdown,
    postEffectiveSlowdown,
    cpuThrottleVerified: true,
    invalidReason: null,
  };
}

/**
 * Executes the lightweight deterministic fixed-work probe inside a Chromium page.
 * When `recordExcludeWindow` is true, records `[start, end]` on `window.__vitaltestProbeWindows`
 * so `inPage.ts` excludes any `longtask` entry caused by this probe from TBT.
 */
export async function runInPageCpuProbe(
  page: Page,
  iterations: number = CPU_PROBE_ITERATIONS,
  recordExcludeWindow: boolean = false
): Promise<number> {
  return page.evaluate(
    ({ iters, exclude }) => {
      const start = performance.now();
      let acc = 0;
      for (let i = 0; i < iters; i += 1) {
        acc = (acc + Math.sqrt(acc + i + 1)) % 100000;
      }
      const end = performance.now();
      (window as unknown as { __vitaltestCpuProbeAcc?: number }).__vitaltestCpuProbeAcc =
        acc;
      if (exclude) {
        const w = window as unknown as {
          __vitaltestProbeWindows?: Array<{ start: number; end: number }>;
        };
        if (!w.__vitaltestProbeWindows) {
          w.__vitaltestProbeWindows = [];
        }
        w.__vitaltestProbeWindows.push({ start, end });
      }
      return end - start;
    },
    { iters: iterations, exclude: recordExcludeWindow }
  );
}

/**
 * Pure helper for interleaved per-pass baseline measurement:
 * discards 1 warmup probe, then runs `runs` timed probes and returns their median (ms).
 * Accepting `runProbe` as a parameter keeps this directly unit-testable.
 */
export async function measureInterleavedBaseline(
  runProbe: () => Promise<number>,
  runs: number = CPU_PROBE_BASELINE_RUNS
): Promise<number> {
  // Discard one warmup execution so TurboFan compiles the loop before timing.
  await runProbe();
  const samples: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    samples.push(await runProbe());
  }
  const med = medianValue(samples);
  if (med === null || med <= 0) {
    throw new Error("Failed to measure positive CPU probe baseline duration");
  }
  return Number(med.toFixed(2));
}

/**
 * Pure helper determining whether the CLI must exit non-zero for a run result.
 */
export function shouldExitNonZero(summary: {
  insufficientValidPasses: boolean;
  validPassCount: number;
  passCount: number;
  crashedPassCount: number;
}): boolean {
  return (
    summary.insufficientValidPasses ||
    summary.validPassCount < summary.passCount ||
    summary.crashedPassCount > 0
  );
}

/**
 * Opens a fresh UNTHROTTLED context+page on the same fixture origin (`originUrl`),
 * discards one warm-up probe, and returns the median of `runs` identical probes.
 */
export async function measureCpuProbeBaseline(
  browser: Browser,
  originUrl: string = "about:blank",
  iterations: number = CPU_PROBE_ITERATIONS,
  runs: number = CPU_PROBE_BASELINE_RUNS
): Promise<number> {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto(originUrl, { waitUntil: "load" });
    return await measureInterleavedBaseline(
      () => runInPageCpuProbe(page, iterations, false),
      runs
    );
  } finally {
    await context.close();
  }
}
