/**
 * Pure web.dev LCP sub-parts breakdown and LCP element identity tracking
 * (informational only; never emits a verdict).
 *
 * For image / resource LCP:
 *   ttfbMs                 = navigation.responseStart
 *   resourceLoadDelayMs    = resource.requestStart - ttfbMs
 *   resourceLoadDurationMs = resource.responseEnd - resource.requestStart
 *   elementRenderDelayMs   = lcpMs - resource.responseEnd
 *
 * For text LCP (no resource URL or no matching resource entry):
 *   ttfbMs                 = navigation.responseStart
 *   resourceLoadDelayMs    = null
 *   resourceLoadDurationMs = null
 *   elementRenderDelayMs   = lcpMs - ttfbMs
 */

export interface LcpElementInfo {
  tag: string | null;
  id: string | null;
  url: string | null;
  size: number | null;
}

export interface LcpSubParts {
  ttfbMs: number | null;
  resourceLoadDelayMs: number | null;
  resourceLoadDurationMs: number | null;
  elementRenderDelayMs: number | null;
}

export interface LcpDiagnostics {
  element: LcpElementInfo | null;
  subParts: LcpSubParts | null;
}

export interface ComputeLcpBreakdownInput {
  lcpMs: number | null;
  element: LcpElementInfo | null;
  navResponseStartMs: number | null;
  resourceTiming: {
    requestStart: number;
    responseEnd: number;
  } | null;
}

function roundMs(value: number): number {
  return Number(Math.max(0, value).toFixed(2));
}

export function computeLcpBreakdown(
  input: ComputeLcpBreakdownInput
): LcpDiagnostics {
  if (input.lcpMs === null || !Number.isFinite(input.lcpMs)) {
    return { element: input.element, subParts: null };
  }

  const ttfbMs =
    input.navResponseStartMs !== null && Number.isFinite(input.navResponseStartMs)
      ? roundMs(input.navResponseStartMs)
      : null;

  const isResourceLcp =
    Boolean(input.element?.url) &&
    input.resourceTiming !== null &&
    Number.isFinite(input.resourceTiming.requestStart) &&
    Number.isFinite(input.resourceTiming.responseEnd);

  if (!isResourceLcp) {
    return {
      element: input.element,
      subParts: {
        ttfbMs,
        resourceLoadDelayMs: null,
        resourceLoadDurationMs: null,
        elementRenderDelayMs:
          ttfbMs === null ? null : roundMs(input.lcpMs - ttfbMs),
      },
    };
  }

  const reqStart = input.resourceTiming!.requestStart;
  const respEnd = input.resourceTiming!.responseEnd;

  return {
    element: input.element,
    subParts: {
      ttfbMs,
      resourceLoadDelayMs: ttfbMs === null ? null : roundMs(reqStart - ttfbMs),
      resourceLoadDurationMs: roundMs(respEnd - reqStart),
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
