import net from "node:net";
import { performance } from "node:perf_hooks";

export const SHAPING_PROBE_RTT_RUNS = 5;
export const SHAPING_PROBE_RTT_TOLERANCE_RATIO = 0.25;
export const SHAPING_PROBE_RTT_MIN_DELTA_MS = 10;
export const SHAPING_PROBE_TIMEOUT_MS = 10_000;
const MIN_THROUGHPUT_PROBE_BYTES = 10_000;

export interface ShapingProbeResult {
  probeTarget: string;
  probeSource?: "sidecar" | "target-fallback";
  downloadProbeUrl: string | null;
  baselineRttMs: number | null;
  shapedRttMs: number | null;
  expectedRttMs: number;
  rttDeltaPct: number | null;
  achievedDownloadKbps: number | null;
  expectedDownloadKbps: number;
  downloadProbeBytes: number | null;
  warnings: string[];
}

export function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function evaluateShapingProbeRtt(
  shapedRttMs: number | null,
  expectedRttMs: number,
  toleranceRatio: number = SHAPING_PROBE_RTT_TOLERANCE_RATIO,
  minDeltaMs: number = SHAPING_PROBE_RTT_MIN_DELTA_MS
): { rttDeltaPct: number | null; warning: string | null } {
  if (shapedRttMs === null) {
    return {
      rttDeltaPct: null,
      warning: `Shaping probe could not measure shaped TCP connect RTT (expected ~${expectedRttMs} ms).`,
    };
  }
  if (expectedRttMs <= 0) {
    return { rttDeltaPct: null, warning: null };
  }
  const deltaMs = shapedRttMs - expectedRttMs;
  const deltaPct = (deltaMs / expectedRttMs) * 100;
  const allowedDeltaMs = Math.max(expectedRttMs * toleranceRatio, minDeltaMs);
  if (Math.abs(deltaMs) > allowedDeltaMs) {
    return {
      rttDeltaPct: Number(deltaPct.toFixed(1)),
      warning: `Shaping probe RTT (${shapedRttMs.toFixed(1)} ms) differs from preset rttMs (${expectedRttMs} ms) by ${deltaMs.toFixed(1)} ms (${deltaPct.toFixed(1)}%, > max(${(toleranceRatio * 100).toFixed(0)}%, ${minDeltaMs} ms) = ${allowedDeltaMs.toFixed(1)} ms tolerance).`,
    };
  }
  return { rttDeltaPct: Number(deltaPct.toFixed(1)), warning: null };
}

export function computeDownloadKbps(bytes: number, durationMs: number): number | null {
  if (bytes <= 0 || durationMs <= 0) return null;
  return Number((((bytes * 8) / (durationMs / 1000)) / 1000).toFixed(1));
}

export function parseProbeTarget(urlString: string): {
  host: string;
  port: number;
  origin: string;
} {
  const url = new URL(urlString);
  const port = url.port
    ? Number.parseInt(url.port, 10)
    : url.protocol === "https:"
      ? 443
      : 80;
  return { host: url.hostname, port, origin: url.origin };
}

function measureSingleTcpConnect(
  host: string,
  port: number,
  timeoutMs: number
): Promise<number> {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const socket = net.connect({ host, port });
    let settled = false;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) {
        reject(err);
      } else {
        resolve(performance.now() - start);
      }
    };

    socket.setTimeout(timeoutMs, () => {
      finish(new Error(`TCP connect timed out after ${timeoutMs}ms`));
    });
    socket.once("connect", () => finish());
    socket.once("error", (err) => finish(err));
  });
}

/**
 * Measures median TCP connect time (uses TCP, not ICMP, so it works against remote URLs too).
 */
export async function measureTcpConnectRtt(
  host: string,
  port: number,
  runs: number = SHAPING_PROBE_RTT_RUNS,
  timeoutMs: number = SHAPING_PROBE_TIMEOUT_MS
): Promise<number | null> {
  const samples: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    try {
      const rtt = await measureSingleTcpConnect(host, port, timeoutMs);
      samples.push(rtt);
    } catch {
      // Skip failed connect sample; report null if all fail.
    }
  }
  const med = medianOf(samples);
  return med === null ? null : Number(med.toFixed(2));
}

export interface DownloadProbeMeasurement {
  url: string;
  bytes: number | null;
  achievedDownloadKbps: number | null;
  warning: string | null;
}

/**
 * Downloads a known-size fixture asset (`/assets/probe.bin` ~3 MB incompressible binary
 * when available on the target origin, then `/assets/hero.bmp?weight=heavy`, otherwise
 * the target URL itself) and computes achieved kbps.
 *
 * Note: TCP slow start biases short transfers downward, so even with a ~3 MB probe,
 * relatively short or high-RTT transfers will still read lower than steady-state
 * shaped bandwidth.
 */
export async function measureDownloadThroughput(
  targetUrl: string,
  timeoutMs: number = SHAPING_PROBE_TIMEOUT_MS * 3,
  probeUrlOverride?: string | null
): Promise<DownloadProbeMeasurement> {
  const candidateUrls: string[] = [];
  if (probeUrlOverride && probeUrlOverride.trim().length > 0) {
    candidateUrls.push(probeUrlOverride.trim());
  } else {
    const target = new URL(targetUrl);
    candidateUrls.push(
      new URL("/assets/probe.bin", target.origin).toString(),
      new URL("/assets/hero.bmp?weight=heavy", target.origin).toString(),
      targetUrl
    );
  }

  for (const url of candidateUrls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const start = performance.now();
      const res = await fetch(url, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!res.ok) {
        clearTimeout(timer);
        continue;
      }
      const buf = await res.arrayBuffer();
      const durationMs = performance.now() - start;
      clearTimeout(timer);
      const bytes = buf.byteLength;
      const kbps = computeDownloadKbps(bytes, durationMs);
      const warning =
        bytes < MIN_THROUGHPUT_PROBE_BYTES
          ? `Download probe asset (${url}) was only ${bytes} bytes; achieved kbps may be dominated by handshake/RTT.`
          : null;
      return { url, bytes, achievedDownloadKbps: kbps, warning };
    } catch {
      clearTimeout(timer);
    }
  }

  return {
    url: targetUrl,
    bytes: null,
    achievedDownloadKbps: null,
    warning: `Download throughput probe failed against ${targetUrl}.`,
  };
}
