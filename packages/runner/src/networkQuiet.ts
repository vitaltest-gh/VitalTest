import {
  extractUrlScheme,
  NON_NETWORK_SCHEMES,
} from "./collect/nodeMetrics.js";

export const DEFAULT_NETWORK_QUIET_MS = 500;
export const DEFAULT_NETWORK_QUIET_TIMEOUT_MS = 30_000;

/** Only http: and https: requests block network settling. */
export const COUNTED_NETWORK_SCHEMES = new Set(["http", "https"]);

/** Persistent streaming resource types ignored during settling (media stays counted). */
export const IGNORED_RESOURCE_TYPES = new Set(["websocket", "eventsource"]);

export interface NetworkRequestLike {
  url: () => string;
  resourceType: () => string;
  redirectedFrom?: () => NetworkRequestLike | null;
}

export interface NetworkEventTarget {
  on(event: "request", listener: (req: NetworkRequestLike) => void): unknown;
  on(event: "requestfinished", listener: (req: NetworkRequestLike) => void): unknown;
  on(event: "requestfailed", listener: (req: NetworkRequestLike) => void): unknown;
  off(event: "request", listener: (req: NetworkRequestLike) => void): unknown;
  off(event: "requestfinished", listener: (req: NetworkRequestLike) => void): unknown;
  off(event: "requestfailed", listener: (req: NetworkRequestLike) => void): unknown;
}

export interface NetworkQuietOptions {
  quietMs?: number;
  timeoutMs?: number;
}

export interface NetworkQuietResult {
  reason: "idle" | "timeout";
  settleMs: number;
  inFlightUrls: string[];
  ignoredInFlight: Record<string, number>;
}

export interface NetworkTrackerHandle {
  waitForNetworkQuiet: (options?: NetworkQuietOptions) => Promise<NetworkQuietResult>;
  listInFlight: (limit?: number) => string[];
  getIgnoredInFlightCounts: () => Record<string, number>;
  detach: () => void;
}

function classifyRequest(req: NetworkRequestLike): {
  counted: boolean;
  ignoreKey: string | null;
} {
  const scheme = extractUrlScheme(req.url());
  if (NON_NETWORK_SCHEMES.has(scheme)) {
    return { counted: false, ignoreKey: scheme };
  }
  const resourceType = (req.resourceType?.() ?? "").toLowerCase();
  if (IGNORED_RESOURCE_TYPES.has(resourceType)) {
    return { counted: false, ignoreKey: resourceType };
  }
  if (!COUNTED_NETWORK_SCHEMES.has(scheme)) {
    return { counted: false, ignoreKey: scheme || "unknown" };
  }
  return { counted: true, ignoreKey: null };
}

function deleteRedirectAncestors(
  req: NetworkRequestLike,
  counted: Map<NetworkRequestLike, string>,
  ignored: Map<NetworkRequestLike, string>
): void {
  const seen = new Set<NetworkRequestLike>();
  let prev = req.redirectedFrom?.() ?? null;
  while (prev && !seen.has(prev)) {
    seen.add(prev);
    counted.delete(prev);
    ignored.delete(prev);
    prev = prev.redirectedFrom?.() ?? null;
  }
}

/**
 * Installs a per-page network tracker that MUST be attached BEFORE the first
 * navigation and kept alive for the whole pass, so requests started earlier
 * than `waitForNetworkQuiet()` are still counted.
 */
export function installNetworkTracker(
  page: NetworkEventTarget
): NetworkTrackerHandle {
  const counted = new Map<NetworkRequestLike, string>();
  const ignored = new Map<NetworkRequestLike, string>();
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const cb of [...listeners]) {
      cb();
    }
  };

  const onRequest = (req: NetworkRequestLike) => {
    // Drop any previous hop(s) of a redirect chain immediately to avoid double-counting or leaks.
    deleteRedirectAncestors(req, counted, ignored);
    const cls = classifyRequest(req);
    if (cls.counted) {
      counted.set(req, req.url());
    } else if (cls.ignoreKey) {
      ignored.set(req, cls.ignoreKey);
    }
    notify();
  };

  const onDone = (req: NetworkRequestLike) => {
    counted.delete(req);
    ignored.delete(req);
    deleteRedirectAncestors(req, counted, ignored);
    notify();
  };

  page.on("request", onRequest);
  page.on("requestfinished", onDone);
  page.on("requestfailed", onDone);

  const getIgnoredInFlightCounts = (): Record<string, number> => {
    const counts: Record<string, number> = {};
    for (const key of ignored.values()) {
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return counts;
  };

  const listInFlight = (limit: number = 20): string[] =>
    [...counted.values()].slice(0, limit);

  const waitForNetworkQuiet = (
    options: NetworkQuietOptions = {}
  ): Promise<NetworkQuietResult> => {
    const quietMs = options.quietMs ?? DEFAULT_NETWORK_QUIET_MS;
    const timeoutMs = options.timeoutMs ?? DEFAULT_NETWORK_QUIET_TIMEOUT_MS;
    const startMs = Date.now();

    return new Promise<NetworkQuietResult>((resolve) => {
      let settled = false;
      let quietTimer: ReturnType<typeof setTimeout> | null = null;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

      const clearTimers = () => {
        if (quietTimer !== null) {
          clearTimeout(quietTimer);
          quietTimer = null;
        }
        if (timeoutTimer !== null) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
      };

      const finish = (reason: "idle" | "timeout") => {
        if (settled) return;
        settled = true;
        listeners.delete(syncQuietTimer);
        clearTimers();
        resolve({
          reason,
          settleMs: Date.now() - startMs,
          inFlightUrls: reason === "timeout" ? listInFlight() : [],
          ignoredInFlight: getIgnoredInFlightCounts(),
        });
      };

      const syncQuietTimer = () => {
        if (settled) return;
        if (counted.size === 0) {
          if (quietTimer === null) {
            quietTimer = setTimeout(() => finish("idle"), quietMs);
          }
        } else if (quietTimer !== null) {
          // A new counted request started inside the quiet window: reset the timer.
          clearTimeout(quietTimer);
          quietTimer = null;
        }
      };

      listeners.add(syncQuietTimer);
      timeoutTimer = setTimeout(() => finish("timeout"), timeoutMs);
      syncQuietTimer();
    });
  };

  return {
    waitForNetworkQuiet,
    listInFlight,
    getIgnoredInFlightCounts,
    detach() {
      page.off("request", onRequest);
      page.off("requestfinished", onDone);
      page.off("requestfailed", onDone);
      listeners.clear();
      counted.clear();
      ignored.clear();
    },
  };
}
