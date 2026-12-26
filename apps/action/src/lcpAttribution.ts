/**
 * Pure LCP attribution helper for PR comments (Step 2.2b).
 *
 * When LCP is flagged REGRESSION or IMPROVEMENT and both sides have sub-parts:
 * - Computes per-part median deltas (head - base) across TTFB, Resource load delay,
 *   Request queue, Resource load duration, and Element render delay.
 * - Sorts contributors by |delta| descending and names the largest as
 *   "the largest contributor" (never "cause").
 * - Notes when the LCP element changed (tag + path, or "now text" / "was text").
 * - Flags when sum(part deltas) differs from the LCP median delta by more than
 *   max(50 ms, 20% of |lcpDelta|) with "the parts do not fully add up (medians)".
 */

import type { CompareResultInput } from "./render.js";

export interface LcpPartDelta {
  key: "ttfbMs" | "resourceLoadDelayMs" | "requestQueueMs" | "resourceLoadDurationMs" | "elementRenderDelayMs";
  label: string;
  baseMs: number;
  headMs: number;
  deltaMs: number;
  isLargest: boolean;
}

export interface LcpAttributionResult {
  parts: LcpPartDelta[];
  largest: LcpPartDelta;
  sumOfPartDeltasMs: number;
  lcpDeltaMs: number | null;
  partsDoNotAddUp: boolean;
  elementChangeLine: string | null;
}

const PART_SPECS: ReadonlyArray<{
  key: LcpPartDelta["key"];
  label: string;
}> = [
  { key: "ttfbMs", label: "TTFB" },
  { key: "resourceLoadDelayMs", label: "Resource load delay" },
  { key: "requestQueueMs", label: "Request queue" },
  { key: "resourceLoadDurationMs", label: "Resource load duration" },
  { key: "elementRenderDelayMs", label: "Element render delay" },
];

export function parseLcpIdentityTagAndPath(rawIdentity: string): {
  tag: string;
  path: string | null;
  key: string;
  display: string;
} {
  const match = rawIdentity.match(/^([A-Za-z0-9_-]+(?:#[^\s(]+)?)(?:\s*\(([^)]+)\))?$/);
  const tagPart = match?.[1] ?? rawIdentity;
  const tag = tagPart.split("#")[0]!.toUpperCase();
  const rawUrl = match?.[2]?.trim() ?? null;
  if (!rawUrl) {
    return { tag, path: null, key: `${tag}|text`, display: `${tag} (text)` };
  }
  let path = rawUrl;
  try {
    path = new URL(rawUrl).pathname || "/";
  } catch {
    path = rawUrl.split("?")[0]?.split("#")[0] || rawUrl;
  }
  return { tag, path, key: `${tag}|${path}`, display: `${tag} \`${path}\`` };
}

export function computeLcpAttribution(
  compare: CompareResultInput
): LcpAttributionResult | null {
  if (
    compare.overallVerdict === "INCONCLUSIVE" ||
    compare.lossRegime === "resilience" ||
    compare.overallVerdict === "RESILIENCE_ONLY"
  ) {
    return null;
  }

  const lcpMetric = compare.metrics.find((m) => m.metric === "lcpMs");
  if (
    !lcpMetric ||
    (lcpMetric.finalVerdict !== "REGRESSION" &&
      lcpMetric.finalVerdict !== "IMPROVEMENT")
  ) {
    return null;
  }

  const diag = compare.lcpDiagnostics;
  if (!diag) return null;

  const parts: LcpPartDelta[] = [];
  for (const spec of PART_SPECS) {
    const baseVal = diag.base[spec.key];
    const headVal = diag.head[spec.key];
    if (
      typeof baseVal !== "number" ||
      !Number.isFinite(baseVal) ||
      typeof headVal !== "number" ||
      !Number.isFinite(headVal)
    ) {
      continue;
    }
    parts.push({
      key: spec.key,
      label: spec.label,
      baseMs: Number(baseVal.toFixed(1)),
      headMs: Number(headVal.toFixed(1)),
      deltaMs: Number((headVal - baseVal).toFixed(1)),
      isLargest: false,
    });
  }

  if (parts.length === 0) return null;

  parts.sort((a, b) => Math.abs(b.deltaMs) - Math.abs(a.deltaMs));
  parts[0]!.isLargest = true;
  const largest = parts[0]!;

  const sumOfPartDeltasMs = Number(
    parts.reduce((acc, p) => acc + p.deltaMs, 0).toFixed(1)
  );
  const lcpDeltaMs =
    typeof lcpMetric.deltaAbs === "number" && Number.isFinite(lcpMetric.deltaAbs)
      ? lcpMetric.deltaAbs
      : null;

  let partsDoNotAddUp = false;
  if (lcpDeltaMs !== null) {
    const diff = Math.abs(sumOfPartDeltasMs - lcpDeltaMs);
    const tolerance = Math.max(50, Math.abs(lcpDeltaMs) * 0.2);
    partsDoNotAddUp = diff > tolerance;
  }

  let elementChangeLine: string | null = null;
  const baseIdRaw = diag.base.identities[0];
  const headIdRaw = diag.head.identities[0];
  if (baseIdRaw && headIdRaw) {
    const b = parseLcpIdentityTagAndPath(baseIdRaw);
    const h = parseLcpIdentityTagAndPath(headIdRaw);
    if (b.key !== h.key) {
      if (b.path !== null && h.path === null) {
        elementChangeLine = `LCP element changed: ${b.display} → ${h.tag} (now text).`;
      } else if (b.path === null && h.path !== null) {
        elementChangeLine = `LCP element changed: ${b.tag} (was text) → ${h.display}.`;
      } else {
        elementChangeLine = `LCP element changed: ${b.display} → ${h.display}.`;
      }
    }
  }

  return {
    parts,
    largest,
    sumOfPartDeltasMs,
    lcpDeltaMs,
    partsDoNotAddUp,
    elementChangeLine,
  };
}

export function formatLcpAttributionMarkdown(
  compare: CompareResultInput
): string {
  const attr = computeLcpAttribution(compare);
  if (!attr) return "";

  const fmtSign = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(1)} ms`;
  const lines: string[] = [];
  lines.push("### Where the LCP change comes from");
  lines.push("");
  lines.push(
    `**${attr.largest.label}** (${fmtSign(attr.largest.deltaMs)}: ${attr.largest.baseMs.toFixed(1)} ms → ${attr.largest.headMs.toFixed(1)} ms) was the largest contributor among the LCP sub-parts.`
  );
  lines.push("");
  lines.push("| Sub-part | Base median | Head median | Δ |");
  lines.push("|---|---:|---:|---:|");
  for (const p of attr.parts) {
    const badge = p.isLargest ? " (largest contributor)" : "";
    lines.push(
      `| ${p.label}${badge} | ${p.baseMs.toFixed(1)} ms | ${p.headMs.toFixed(1)} ms | ${fmtSign(p.deltaMs)} |`
    );
  }
  if (attr.elementChangeLine) {
    lines.push("");
    lines.push(`- ${attr.elementChangeLine}`);
  }
  if (attr.partsDoNotAddUp) {
    lines.push("");
    lines.push(
      `_Note: the parts do not fully add up (medians): sub-part deltas sum to ${fmtSign(attr.sumOfPartDeltasMs)}, while the LCP median delta is ${attr.lcpDeltaMs === null ? "n/a" : fmtSign(attr.lcpDeltaMs)}._`
    );
  }
  return lines.join("\n");
}
