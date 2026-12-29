import { readFileSync } from "node:fs";
import type { CDPSession } from "playwright";

/**
 * Sampling interval for JS heap peak polling via CDP Performance.getMetrics.
 * Peaks that occur strictly between samples can be missed.
 */
export const HEAP_SAMPLE_INTERVAL_MS = 100;

export interface CdpTransferTrackerStats {
  totalEncodedBytes: number;
  requestCount: number;
  ignoredUnmatchedCount: number;
  ignoredUnmatchedBytes: number;
  ignoredNonNetworkCount: number;
  ignoredBlockedCount: number;
}

export interface CdpTransferTracker {
  onRequestWillBeSent: (event: {
    requestId?: string;
    request?: { url?: string };
  }) => void;
  onLoadingFinished: (event: {
    requestId?: string;
    encodedDataLength?: number;
  }) => void;
  onLoadingFailed: (event: {
    requestId?: string;
  }) => void;
  getStats: () => CdpTransferTrackerStats;
}

/**
 * Pure CDP transfer accounting tracker matching `Network.loadingFinished` events
 * against prior `Network.requestWillBeSent` events.
 *
 * Root cause (VitalTest Issue #3):
 * Chromium emits a synthetic `Network.loadingFinished` event with a 32-hex loaderId,
 * NO matching `Network.requestWillBeSent`, and `encodedDataLength = srcdoc.length`
 * when a script injects an `<iframe srcdoc="...">` (e.g. Netlify's HUD drawer script).
 * Those bytes are inline HTML already carried by the script/document — not network traffic.
 * Ignoring unmatched `loadingFinished` events (and non-network schemes / blocked URLs)
 * aligns CDP transfer totals with Playwright's HAR while keeping `reconcileTransfer()`
 * as the safety net.
 */
export function createCdpTransferTracker(
  isBlockedUrl?: (url: string) => boolean
): CdpTransferTracker {
  const seenUrlByRequestId = new Map<string, string>();
  let totalEncodedBytes = 0;
  let requestCount = 0;
  let ignoredUnmatchedCount = 0;
  let ignoredUnmatchedBytes = 0;
  let ignoredNonNetworkCount = 0;
  let ignoredBlockedCount = 0;

  return {
    onRequestWillBeSent(event) {
      if (
        typeof event.requestId === "string" &&
        event.requestId.length > 0 &&
        typeof event.request?.url === "string"
      ) {
        seenUrlByRequestId.set(event.requestId, event.request.url);
      }
    },
    onLoadingFinished(event) {
      const bytes =
        typeof event.encodedDataLength === "number" &&
        Number.isFinite(event.encodedDataLength) &&
        event.encodedDataLength > 0
          ? event.encodedDataLength
          : 0;
      const url =
        typeof event.requestId === "string"
          ? seenUrlByRequestId.get(event.requestId)
          : undefined;
      if (typeof event.requestId === "string") {
        seenUrlByRequestId.delete(event.requestId);
      }

      if (url === undefined) {
        ignoredUnmatchedCount += 1;
        ignoredUnmatchedBytes += bytes;
        return;
      }

      const scheme = extractUrlScheme(url);
      if (NON_NETWORK_SCHEMES.has(scheme)) {
        ignoredNonNetworkCount += 1;
        return;
      }

      if (isBlockedUrl?.(url)) {
        ignoredBlockedCount += 1;
        return;
      }

      requestCount += 1;
      totalEncodedBytes += bytes;
    },
    onLoadingFailed(event) {
      if (typeof event.requestId === "string") {
        seenUrlByRequestId.delete(event.requestId);
      }
    },
    getStats() {
      return {
        totalEncodedBytes,
        requestCount,
        ignoredUnmatchedCount,
        ignoredUnmatchedBytes,
        ignoredNonNetworkCount,
        ignoredBlockedCount,
      };
    },
  };
}

export interface NodeMetricsHandle {
  stop: () => Promise<{
    jsHeapPeakMb: number | null;
    totalTransferredKb: number;
    heapSamples: number;
    requestCount: number;
    ignoredUnmatchedCount: number;
    ignoredUnmatchedBytes: number;
    ignoredNonNetworkCount: number;
    ignoredBlockedCount: number;
  }>;
}

/**
 * Starts collecting JS heap peak (periodic CDP Performance.getMetrics) and
 * total encoded transfer bytes (CDP Network.loadingFinished matched against
 * Network.requestWillBeSent).
 */
export async function startNodeMetricsCollector(
  cdp: CDPSession,
  intervalMs: number = HEAP_SAMPLE_INTERVAL_MS,
  options?: { isBlockedUrl?: (url: string) => boolean }
): Promise<NodeMetricsHandle> {
  await cdp.send("Performance.enable");
  await cdp.send("Network.enable");

  let maxHeapBytes: number | null = null;
  let heapSamples = 0;
  let polling = false;
  let stopped = false;

  const tracker = createCdpTransferTracker(options?.isBlockedUrl);
  const onRequestWillBeSent = (event: {
    requestId?: string;
    request?: { url?: string };
  }) => {
    tracker.onRequestWillBeSent(event);
  };
  const onLoadingFinished = (event: {
    requestId?: string;
    encodedDataLength?: number;
  }) => {
    tracker.onLoadingFinished(event);
  };
  const onLoadingFailed = (event: { requestId?: string }) => {
    tracker.onLoadingFailed(event);
  };
  cdp.on("Network.requestWillBeSent", onRequestWillBeSent);
  cdp.on("Network.loadingFinished", onLoadingFinished);
  cdp.on("Network.loadingFailed", onLoadingFailed);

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
      cdp.off("Network.requestWillBeSent", onRequestWillBeSent);
      cdp.off("Network.loadingFinished", onLoadingFinished);
      cdp.off("Network.loadingFailed", onLoadingFailed);

      const stats = tracker.getStats();
      return {
        jsHeapPeakMb:
          maxHeapBytes === null ? null : maxHeapBytes / (1024 * 1024),
        totalTransferredKb: stats.totalEncodedBytes / 1024,
        heapSamples,
        requestCount: stats.requestCount,
        ignoredUnmatchedCount: stats.ignoredUnmatchedCount,
        ignoredUnmatchedBytes: stats.ignoredUnmatchedBytes,
        ignoredNonNetworkCount: stats.ignoredNonNetworkCount,
        ignoredBlockedCount: stats.ignoredBlockedCount,
      };
    },
  };
}

/**
 * Maximum allowed relative divergence between CDP Network.loadingFinished
 * encoded bytes and Playwright HAR response._transferSize before flagging MISMATCH.
 * Accounts for minor browser framing/timing differences between the two sources.
 */
export const HAR_RECONCILE_TOLERANCE_RATIO = 0.05;

export const NON_NETWORK_SCHEMES = new Set([
  "blob",
  "data",
  "about",
  "file",
  "chrome-extension",
]);

export const NETWORK_SCHEMES = new Set(["http", "https", "ws", "wss"]);

export const MAX_UNMEASURED_DETAILS = 20;

export type TransferReconciliationStatus =
  | "OK"
  | "OK_WITH_UNMEASURED"
  | "MISMATCH";

export interface UnmeasuredHarEntry {
  url: string;
  status: number | null;
  resourceType: string | null;
}

export interface TransferReconciliation {
  cdpKb: number;
  harKb: number | null;
  diffPct: number | null;
  status: TransferReconciliationStatus;
  skipped: Record<string, number>;
  unmeasuredCount: number;
  unmeasured: UnmeasuredHarEntry[];
}

interface HarEntry {
  request?: {
    url?: string;
  };
  response?: {
    status?: number;
    _transferSize?: number;
    headersSize?: number;
    bodySize?: number;
    _failureText?: string;
  };
  _resourceType?: string;
}

interface HarFile {
  log?: {
    entries?: HarEntry[];
  };
}

export function extractUrlScheme(rawUrl: string): string {
  const idx = rawUrl.indexOf(":");
  if (idx <= 0) return "";
  return rawUrl.slice(0, idx).toLowerCase();
}

/**
 * Scheme-aware HAR transfer analyzer for Playwright HAR files (`recordHar: { mode: "full" }`).
 * - Non-network schemes (`blob:`, `data:`, `about:`, `file:`, `chrome-extension:`) are skipped
 *   and counted per scheme in `skipped`.
 * - Network entries (`http:`, `https:`, `ws:`, `wss:` — or any other unknown scheme) with a
 *   valid non-negative `_transferSize` are summed into `harKb`.
 * - Network entries with a missing or negative `_transferSize` (including `status: 0`,
 *   `_failureText`, etc.) are NOT added to the sum and are recorded in `unmeasuredCount`
 *   plus up to `MAX_UNMEASURED_DETAILS` entries in `unmeasured`.
 * - Returns `harKb: null` only if the HAR file cannot be read or is malformed.
 */
export function analyzeHarTransfer(
  harPath: string,
  options?: { isBlockedUrl?: (url: string) => boolean }
): {
  harKb: number | null;
  skipped: Record<string, number>;
  unmeasuredCount: number;
  unmeasured: UnmeasuredHarEntry[];
} {
  const skipped: Record<string, number> = {};
  const unmeasured: UnmeasuredHarEntry[] = [];
  let unmeasuredCount = 0;

  try {
    const raw = JSON.parse(readFileSync(harPath, "utf8")) as HarFile;
    if (!Array.isArray(raw.log?.entries)) {
      return { harKb: null, skipped, unmeasuredCount, unmeasured };
    }

    let totalBytes = 0;
    for (const entry of raw.log.entries) {
      const url = typeof entry.request?.url === "string" ? entry.request.url : "";
      const scheme = extractUrlScheme(url);
      if (NON_NETWORK_SCHEMES.has(scheme)) {
        skipped[scheme] = (skipped[scheme] ?? 0) + 1;
        continue;
      }
      if (options?.isBlockedUrl?.(url)) {
        skipped["blocked"] = (skipped["blocked"] ?? 0) + 1;
        continue;
      }

      const resp = entry.response;
      const transferSize = resp?._transferSize;
      if (
        NETWORK_SCHEMES.has(scheme) &&
        typeof transferSize === "number" &&
        Number.isFinite(transferSize) &&
        transferSize >= 0
      ) {
        totalBytes += transferSize;
        continue;
      }

      // Unknown scheme with a valid non-negative _transferSize is still counted
      // rather than silently ignored; missing/negative sizes go to unmeasured.
      if (
        !NETWORK_SCHEMES.has(scheme) &&
        typeof transferSize === "number" &&
        Number.isFinite(transferSize) &&
        transferSize >= 0
      ) {
        totalBytes += transferSize;
        continue;
      }

      unmeasuredCount += 1;
      if (unmeasured.length < MAX_UNMEASURED_DETAILS) {
        unmeasured.push({
          url,
          status:
            typeof resp?.status === "number" && Number.isFinite(resp.status)
              ? resp.status
              : null,
          resourceType:
            typeof entry._resourceType === "string" ? entry._resourceType : null,
        });
      }
    }

    return { harKb: totalBytes / 1024, skipped, unmeasuredCount, unmeasured };
  } catch {
    return { harKb: null, skipped, unmeasuredCount, unmeasured };
  }
}

/**
 * Reconciles CDP transfer bytes against a Playwright HAR file without throwing.
 * - `OK`: within tolerance and no unmeasured network entries.
 * - `OK_WITH_UNMEASURED`: within tolerance, with one or more unmeasured network entries.
 * - `MISMATCH`: HAR unreadable/malformed or differs from CDP by more than `toleranceRatio`
 *   (including a HAR summing to 0 when CDP > 0).
 */
export function reconcileTransfer(
  cdpKb: number,
  harPath: string,
  toleranceRatio: number = HAR_RECONCILE_TOLERANCE_RATIO,
  options?: { isBlockedUrl?: (url: string) => boolean }
): TransferReconciliation {
  const analysis = analyzeHarTransfer(harPath, options);
  if (analysis.harKb === null) {
    return {
      cdpKb,
      harKb: null,
      diffPct: null,
      status: "MISMATCH",
      skipped: analysis.skipped,
      unmeasuredCount: analysis.unmeasuredCount,
      unmeasured: analysis.unmeasured,
    };
  }

  const maxKb = Math.max(cdpKb, analysis.harKb);
  const relativeDiff =
    maxKb === 0 ? 0 : Math.abs(cdpKb - analysis.harKb) / maxKb;
  const diffPct = Number((relativeDiff * 100).toFixed(2));

  let status: TransferReconciliationStatus;
  if (relativeDiff > toleranceRatio) {
    status = "MISMATCH";
  } else if (analysis.unmeasuredCount > 0) {
    status = "OK_WITH_UNMEASURED";
  } else {
    status = "OK";
  }

  return {
    cdpKb,
    harKb: analysis.harKb,
    diffPct,
    status,
    skipped: analysis.skipped,
    unmeasuredCount: analysis.unmeasuredCount,
    unmeasured: analysis.unmeasured,
  };
}

export function formatTransferReconciliationWarnings(
  recon: TransferReconciliation,
  toleranceRatio: number = HAR_RECONCILE_TOLERANCE_RATIO
): string[] {
  const warnings: string[] = [];
  if (recon.status === "MISMATCH") {
    if (recon.harKb === null) {
      warnings.push(
        `TRANSFER MISMATCH (totalTransferredKb UNVERIFIED): HAR file unreadable or malformed (CDP reported ${recon.cdpKb.toFixed(2)} KB).`
      );
    } else {
      warnings.push(
        `TRANSFER MISMATCH (totalTransferredKb UNVERIFIED): CDP=${recon.cdpKb.toFixed(2)} KB vs HAR=${recon.harKb.toFixed(2)} KB (diff=${recon.diffPct?.toFixed(2) ?? "n/a"}% > ${(toleranceRatio * 100).toFixed(1)}% tolerance, unmeasured=${recon.unmeasuredCount}).`
      );
    }
  } else if (recon.status === "OK_WITH_UNMEASURED") {
    const sampleUrls = recon.unmeasured
      .slice(0, 3)
      .map((u) => `${u.url || "<empty>"} (status=${u.status ?? "null"})`)
      .join(", ");
    warnings.push(
      `HAR reconciliation OK_WITH_UNMEASURED: ${recon.unmeasuredCount} network entr${recon.unmeasuredCount === 1 ? "y" : "ies"} lacked valid _transferSize (CDP=${recon.cdpKb.toFixed(2)} KB vs HAR=${recon.harKb?.toFixed(2) ?? "n/a"} KB, diff=${recon.diffPct?.toFixed(2) ?? "n/a"}%).${sampleUrls ? ` Sample: ${sampleUrls}` : ""}`
    );
  }
  return warnings;
}
