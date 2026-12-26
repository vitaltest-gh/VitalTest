import { readFileSync } from "node:fs";
import type { CDPSession } from "playwright";

/**
 * Sampling interval for JS heap peak polling via CDP Performance.getMetrics.
 * Peaks that occur strictly between samples can be missed.
 */
export const HEAP_SAMPLE_INTERVAL_MS = 100;

export interface NodeMetricsHandle {
  stop: () => Promise<{
    jsHeapPeakMb: number | null;
    totalTransferredKb: number;
    heapSamples: number;
    requestCount: number;
  }>;
}

/**
 * Starts collecting JS heap peak (periodic CDP Performance.getMetrics) and
 * total encoded transfer bytes (CDP Network.loadingFinished).
 */
export async function startNodeMetricsCollector(
  cdp: CDPSession,
  intervalMs: number = HEAP_SAMPLE_INTERVAL_MS
): Promise<NodeMetricsHandle> {
  await cdp.send("Performance.enable");
  await cdp.send("Network.enable");

  let maxHeapBytes: number | null = null;
  let heapSamples = 0;
  let totalEncodedBytes = 0;
  let requestCount = 0;
  let polling = false;
  let stopped = false;

  const onLoadingFinished = (event: { encodedDataLength?: number }) => {
    requestCount += 1;
    const bytes = event.encodedDataLength ?? 0;
    if (Number.isFinite(bytes) && bytes > 0) {
      totalEncodedBytes += bytes;
    }
  };
  cdp.on("Network.loadingFinished", onLoadingFinished);

  const sampleHeap = async () => {
    if (polling || stopped) return;
    polling = true;
    try {
      const { metrics } = await cdp.send("Performance.getMetrics");
      const heapMetric = metrics.find((m) => m.name === "JSHeapUsedSize");
      if (heapMetric && Number.isFinite(heapMetric.value)) {
        heapSamples += 1;
        if (maxHeapBytes === null || heapMetric.value > maxHeapBytes) {
          maxHeapBytes = heapMetric.value;
        }
      }
    } catch {
      // Session may be closing; ignore final poll errors.
    } finally {
      polling = false;
    }
  };

  await sampleHeap();
  const timer = setInterval(() => {
    void sampleHeap();
  }, intervalMs);

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      // Take one last reading if no poll is active.
      if (!polling) {
        try {
          const { metrics } = await cdp.send("Performance.getMetrics");
          const heapMetric = metrics.find((m) => m.name === "JSHeapUsedSize");
          if (heapMetric && Number.isFinite(heapMetric.value)) {
            heapSamples += 1;
            if (maxHeapBytes === null || heapMetric.value > maxHeapBytes) {
              maxHeapBytes = heapMetric.value;
            }
          }
        } catch {
          // Session closed
        }
      }
      cdp.off("Network.loadingFinished", onLoadingFinished);

      return {
        jsHeapPeakMb:
          maxHeapBytes === null ? null : maxHeapBytes / (1024 * 1024),
        totalTransferredKb: totalEncodedBytes / 1024,
        heapSamples,
        requestCount,
      };
    },
  };
}

/**
 * Maximum allowed relative divergence between CDP Network.loadingFinished
 * encoded bytes and Playwright HAR response._transferSize before failing loudly.
 * Accounts for minor browser framing/timing differences between the two sources.
 */
export const HAR_RECONCILE_TOLERANCE_RATIO = 0.05;

interface HarEntry {
  response?: {
    _transferSize?: number;
    headersSize?: number;
    bodySize?: number;
  };
}

interface HarFile {
  log?: {
    entries?: HarEntry[];
  };
}

/**
 * Computes total transferred bytes (KB = bytes / 1024) from a Playwright HAR file
 * written with `recordHar: { mode: "full" }` after `context.close()` has flushed it.
 *
 * Returns `null` if the file cannot be read, is malformed, or any entry lacks
 * valid non-negative transfer sizes (e.g. a HAR recorded in `mode: "minimal"`,
 * where Playwright writes headersSize: -1 and bodySize: -1 and omits _transferSize).
 */
export function computeHarTransferredKb(harPath: string): number | null {
  try {
    const raw = JSON.parse(readFileSync(harPath, "utf8")) as HarFile;
    if (!Array.isArray(raw.log?.entries)) {
      return null;
    }
    let totalBytes = 0;
    for (const entry of raw.log.entries) {
      const resp = entry.response;
      if (!resp) {
        return null;
      }
      if (
        typeof resp._transferSize === "number" &&
        Number.isFinite(resp._transferSize) &&
        resp._transferSize >= 0
      ) {
        totalBytes += resp._transferSize;
      } else if (
        typeof resp.headersSize === "number" &&
        Number.isFinite(resp.headersSize) &&
        resp.headersSize >= 0 &&
        typeof resp.bodySize === "number" &&
        Number.isFinite(resp.bodySize) &&
        resp.bodySize >= 0
      ) {
        totalBytes += resp.headersSize + resp.bodySize;
      } else {
        // Never silently coerce missing/-1 HAR sizes to 0.
        return null;
      }
    }
    return totalBytes / 1024;
  } catch {
    return null;
  }
}

/**
 * Fails loudly when CDP transfer bytes and HAR transfer bytes cannot be compared
 * or disagree by more than `toleranceRatio`.
 */
export function checkTransferReconciliation(
  cdpTransferredKb: number,
  harTransferredKb: number | null,
  toleranceRatio: number = HAR_RECONCILE_TOLERANCE_RATIO
): asserts harTransferredKb is number {
  if (harTransferredKb === null) {
    throw new Error(
      `HAR transfer reconciliation failed: HAR file is unreadable or missing valid byte sizes (CDP reported ${cdpTransferredKb.toFixed(2)} KB). Ensure recordHar uses mode: "full" and is read after context.close().`
    );
  }

  const maxKb = Math.max(cdpTransferredKb, harTransferredKb);
  if (maxKb === 0) {
    return;
  }

  const diffKb = Math.abs(cdpTransferredKb - harTransferredKb);
  const relativeDiff = diffKb / maxKb;
  if (relativeDiff > toleranceRatio) {
    throw new Error(
      `Transfer size mismatch between CDP (${cdpTransferredKb.toFixed(2)} KB) and HAR (${harTransferredKb.toFixed(2)} KB): diff=${diffKb.toFixed(2)} KB (${(relativeDiff * 100).toFixed(1)}% > ${(toleranceRatio * 100).toFixed(1)}% tolerance).`
    );
  }
}
