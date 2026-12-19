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
  let polling = false;
  let stopped = false;

  const onLoadingFinished = (event: { encodedDataLength?: number }) => {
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
      };
    },
  };
}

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
 * Roughly reconciles total transferred bytes from a Playwright-written HAR file.
 */
export function computeHarTransferredKb(harPath: string): number | null {
  try {
    const raw = JSON.parse(readFileSync(harPath, "utf8")) as HarFile;
    const entries = raw.log?.entries ?? [];
    let totalBytes = 0;
    for (const entry of entries) {
      const resp = entry.response;
      if (!resp) continue;
      if (typeof resp._transferSize === "number" && resp._transferSize >= 0) {
        totalBytes += resp._transferSize;
      } else {
        const headers = Math.max(0, resp.headersSize ?? 0);
        const body = Math.max(0, resp.bodySize ?? 0);
        totalBytes += headers + body;
      }
    }
    return totalBytes / 1024;
  } catch {
    return null;
  }
}
