/**
 * Pure 5-part LCP breakdown and LCP element identity tracking
 * (informational only; never emits a verdict).
 *
 * Relationship to upstream definitions:
 * - GoogleChrome/web-vitals (`src/attribution/onLCP.ts`) defines 4 sub-parts:
 *     timeToFirstByte      = max(0, responseStart - activationStart)
 *     lcpRequestStart      = max(ttfb, (resource.requestStart || resource.startTime) - activationStart)
 *     lcpResponseEnd       = min(lcpValue, max(lcpRequestStart, resource.responseEnd - activationStart))
 *     resourceLoadDelay    = lcpRequestStart - ttfb
 *     resourceLoadDuration = lcpResponseEnd - lcpRequestStart
 *     elementRenderDelay   = lcpValue - lcpResponseEnd
 *   (When `Timing-Allow-Origin` is missing, `requestStart` is 0 and it falls back to `startTime`.)
 * - web.dev "Optimize Largest Contentful Paint" describes the 4 parts conceptually
 *   ("between TTFB and when the browser starts loading the LCP resource" /
 *   "duration of time it takes to load the LCP resource itself") without specifying
 *   `requestStart` vs `startTime`.
 *
 * Our 5-part breakdown splits `resource.startTime` and `resource.requestStart` so
 * connection/stream queueing is visible separately while still summing to LCP:
 *   ttfbMs                 = max(0, navigation.responseStart)
 *   resourceLoadDelayMs    = max(0, resource.startTime - ttfbMs)
 *   requestQueueMs         = max(0, effectiveRequestStart - resource.startTime)
 *                            where effectiveRequestStart = requestStart > 0 ? requestStart : startTime
 *   resourceLoadDurationMs = max(0, resource.responseEnd - effectiveRequestStart)
 *   elementRenderDelayMs   = max(0, lcpMs - resource.responseEnd)
 *
 * Note: `resourceLoadDelayMs + requestQueueMs` matches `web-vitals`'s `resourceLoadDelay`
 * (barring prerender `activationStart` and clamping differences).
 * Do NOT assume HAR timings agree with these parts: Playwright's HAR omits `timings.blocked`
 * and folds pre-`requestStart` queueing/connection setup into `timings.receive`.
 *
 * For text LCP (no resource URL or no matching resource entry):
 *   ttfbMs                 = max(0, navigation.responseStart)
 *   resourceLoadDelayMs    = null
 *   requestQueueMs         = null
 *   resourceLoadDurationMs = null
 *   elementRenderDelayMs   = max(0, lcpMs - ttfbMs)
 */

export interface LcpElementInfo {
  tag: string | null;
  id: string | null;
  url: string | null;
  size: number | null;
}

export interface LcpResourceTimingRaw {
  startTime: number;
  requestStart: number;
  responseEnd: number;
}

export interface LcpSubParts {
  ttfbMs: number | null;
  resourceLoadDelayMs: number | null;
  requestQueueMs?: number | null;
  resourceLoadDurationMs: number | null;
  elementRenderDelayMs: number | null;
}

export interface LcpDiagnostics {
  element: LcpElementInfo | null;
  subParts: LcpSubParts | null;
  resourceTiming?: LcpResourceTimingRaw | null;
}

export interface ComputeLcpBreakdownInput {
  lcpMs: number | null;
  element: LcpElementInfo | null;
  navResponseStartMs: number | null;
  resourceTiming: LcpResourceTimingRaw | null;
}

function roundMs(value: number): number {
  return Number(Math.max(0, value).toFixed(2));
}

export function computeLcpBreakdown(
  input: ComputeLcpBreakdownInput
): LcpDiagnostics {
  if (input.lcpMs === null || !Number.isFinite(input.lcpMs)) {
    return {
      element: input.element,
      subParts: null,
      resourceTiming: input.resourceTiming ?? null,
    };
  }

  const ttfbMs =
    input.navResponseStartMs !== null && Number.isFinite(input.navResponseStartMs)
      ? roundMs(input.navResponseStartMs)
      : null;

  const isResourceLcp =
    Boolean(input.element?.url) &&
    input.resourceTiming !== null &&
    Number.isFinite(input.resourceTiming.startTime) &&
    Number.isFinite(input.resourceTiming.requestStart) &&
    Number.isFinite(input.resourceTiming.responseEnd);

  if (!isResourceLcp) {
    return {
      element: input.element,
      resourceTiming: null,
      subParts: {
        ttfbMs,
        resourceLoadDelayMs: null,
        requestQueueMs: null,
        resourceLoadDurationMs: null,
        elementRenderDelayMs:
          ttfbMs === null ? null : roundMs(input.lcpMs - ttfbMs),
      },
    };
  }

  const rawStart = input.resourceTiming!.startTime;
  const rawReqStart = input.resourceTiming!.requestStart;
  const respEnd = input.resourceTiming!.responseEnd;
  // Match web-vitals fallback: when requestStart is 0 (e.g. no Timing-Allow-Origin),
  // fall back to startTime so queue is 0 and duration starts at startTime.
  const effectiveReqStart = rawReqStart > 0 ? rawReqStart : rawStart;

  return {
    element: input.element,
    resourceTiming: {
      startTime: Number(rawStart.toFixed(2)),
      requestStart: Number(rawReqStart.toFixed(2)),
      responseEnd: Number(respEnd.toFixed(2)),
    },
    subParts: {
      ttfbMs,
      resourceLoadDelayMs: ttfbMs === null ? null : roundMs(rawStart - ttfbMs),
      requestQueueMs: roundMs(effectiveReqStart - rawStart),
      resourceLoadDurationMs: roundMs(respEnd - effectiveReqStart),
      elementRenderDelayMs: roundMs(input.lcpMs - respEnd),
    },
  };
}

export function formatLcpElementIdentity(
  element: LcpElementInfo | null | undefined
): string {
  if (!element) return "none";
  const tag = element.tag ?? "?";
  const id = element.id ? `#${element.id}` : "";
  const url = element.url ? ` (${element.url})` : "";
  return `${tag}${id}${url}`;
}

export function countLcpIdentityChanges(
  diagnosticsList: readonly (LcpDiagnostics | null | undefined)[]
): {
  distinctCount: number;
  changedPasses: number;
  identities: string[];
} {
  const valid = diagnosticsList.filter(
    (d): d is LcpDiagnostics => d !== null && d !== undefined && d.element !== null
  );
  if (valid.length === 0) {
    return { distinctCount: 0, changedPasses: 0, identities: [] };
  }
  const keys = valid.map((d) => formatLcpElementIdentity(d.element));
  const baseline = keys[0]!;
  const distinct = [...new Set(keys)];
  const changedPasses = keys.filter((k) => k !== baseline).length;
  return {
    distinctCount: distinct.length,
    changedPasses,
    identities: distinct,
  };
}
