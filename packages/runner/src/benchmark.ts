import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

export const BENCHMARK_ITERATIONS = 50_000;
export const BENCHMARK_RUNS = 5;

export interface CpuBenchmarkResult {
  workload: string;
  runsMs: number[];
  medianMs: number;
}

function runOnce(): number {
  const start = performance.now();
  let digest = Buffer.from("vitaltest-cpu-benchmark-v1", "utf8");
  for (let i = 0; i < BENCHMARK_ITERATIONS; i += 1) {
    digest = createHash("sha256").update(digest).digest();
  }
  // Keep digest observable so V8 cannot discard work.
  if (digest.length === 0) {
    throw new Error("unreachable");
  }
  return performance.now() - start;
}

/**
 * Fixed deterministic CPU workload timed on the host BEFORE browser throttling.
 * Measures host single-thread speed so cross-machine differences stay visible
 * (since CDP cpuSlowdown is a multiplier on the host CPU).
 */
export function runCpuBenchmark(): CpuBenchmarkResult {
  const runsMs: number[] = [];
  for (let i = 0; i < BENCHMARK_RUNS; i += 1) {
    runsMs.push(runOnce());
  }
  const sorted = [...runsMs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianMs = sorted[mid]!;

  return {
    workload: `sha256-chain-${BENCHMARK_ITERATIONS}-iterations`,
    runsMs,
    medianMs,
  };
}
