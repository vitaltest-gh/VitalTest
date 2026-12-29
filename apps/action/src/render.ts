/**
 * Pure PR comment renderer for VitalTest (`<!-- vitaltest-pr-report -->`).
 *
 * Product-honesty rules enforced here (and asserted in action.test.ts):
 * - First line is always the hidden idempotency marker.
 * - Human metric names everywhere outside collapsed <details>; technical keys only inside <details>.
 * - No pass/fail badge and no alarm colors or words like "FAILED" anywhere.
 * - REGRESSION/IMPROVEMENT headlines include exact formatted deltas matching the verdict table.
 * - UNCONFIRMED headlines report the % difference as indistinguishable from run-to-run variation
 *   (never claim the change "was noise").
 * - UNCHANGED states "No metric crossed its flag rule." and every metric row shows "Flags at".
 * - INCONCLUSIVE never displays UNCHANGED for any verdict metric.
 * - Resilience loss regime (>1% packet loss) emits no verdicts; shows min/median/max per side.
 * - Non-netem shaping is flagged clearly.
 * - Assumptions footer states unverified preset values in plain language, appends verbatim TRAI
 *   attribution when preset source starts with "TRAI", and states what is NOT emulated.
 * - Run context line redacts sensitive query-string parameter values.
 * - Size guard keeps the comment under 60,000 characters (GitHub limit: 65,536).
 */

import { formatLcpAttributionMarkdown } from "./lcpAttribution.js";
import { TRAI_ATTRIBUTION_TEXT } from "./traiAttribution.js";

export const REPORT_MARKER = "<!-- vitaltest-pr-report -->";
export const MAX_COMMENT_CHARS = 60_000;
const MAX_HEADLINE_METRICS = 3;

export type MetricUnit = "ms" | "KB" | "MB" | "count";

export interface CompareContextInput {
  baseUrl?: string;
  headUrl?: string;
  baseLabel?: string;
  headLabel?: string;
  baseRef?: string;
  headRef?: string;
  flowName?: string;
  runUrl?: string;
  repoUrl?: string;
}

export interface ComparePhaseTimingsInput {
  shapingMs?: number;
  probeMs?: number;
  warmupMs?: number;
  passesMs?: number;
  confirmMs?: number;
  finalizeMs?: number;
}

export interface ResourceDiffRowInput {
  key: string;
  method: string;
  url: string;
  resourceType: string;
  label: "new" | "removed" | "larger" | "smaller";
  baseMedianBytes: number;
  headMedianBytes: number;
  deltaBytes: number;
  baseMedianKb: number;
  headMedianKb: number;
  deltaKb: number;
}

export interface ResourceDiffInput {
  keyRule: string;
  thresholdKb: number;
  maxRows: number;
  baseValidPasses: number;
  headValidPasses: number;
  rows: ResourceDiffRowInput[];
}

export interface CompareMetricInput {
  metric: string;
  unit: MetricUnit;
  tier: "verdict" | "cpu-gated" | "informational";
  regimePolicy?: "verdict" | "confirmRequired" | "noVerdict" | "informational";
  confirmRequired?: boolean;
  floor: number;
  relativeThreshold: number;
  baseMedian: number | null;
  headMedian: number | null;
  deltaAbs: number | null;
  deltaPct: number | null;
  nBase?: number;
  nHead?: number;
  pValue?: number | null;
  practicalFlag?: boolean;
  separationFlag?: boolean | null;
  baseSpread: {
    min: number | null;
    median: number | null;
    max: number | null;
    values?: Array<number | null>;
  };
  headSpread: {
    min: number | null;
    median: number | null;
    max: number | null;
    values?: Array<number | null>;
  };
  firstRoundVerdict: string;
  finalVerdict: string;
  reason?: string | null;
}

export interface ComparePassInput {
  side: "base" | "head";
  valid: boolean;
  transferVerified?: boolean;
  transferReconciliation?: {
    cdpKb: number;
    harKb: number | null;
    diffPct: number | null;
    status: "OK" | "OK_WITH_UNMEASURED" | "MISMATCH";
    skipped?: Record<string, number>;
    unmeasuredCount?: number;
    unmeasured?: Array<{
      url: string;
      status: number | null;
      resourceType: string | null;
    }>;
  } | null;
  cpuThrottle?: {
    requestedRate?: number;
    preEffectiveSlowdown: number | null;
    postEffectiveSlowdown: number | null;
    cpuThrottleVerified?: boolean;
  };
}

export interface SideTargetHealthInput {
  requestedUrl: string;
  requestedOrigin: string;
  finalUrl: string;
  finalOrigin: string;
  status: number | null;
  title: string;
  documentBytes: number | null;
}

export interface RenderCommentOptions {
  /** When false, replaces tested URLs with placeholders and omits origins in <details>. Default: true. */
  showUrls?: boolean;
}

export interface LcpSideDiagnosticsInput {
  ttfbMs: number | null;
  resourceLoadDelayMs: number | null;
  requestQueueMs?: number | null;
  resourceLoadDurationMs: number | null;
  elementRenderDelayMs: number | null;
  distinctElements: number;
  changedPasses: number;
  identities: string[];
}

export interface CompareResultInput {
  schemaVersion: number;
  timestamp?: string;
  context?: CompareContextInput;
  lossRegime: "loss-free" | "low" | "resilience";
  confirmOnFlagTriggered: boolean;
  confirmExtraPairsRun: number;
  overallVerdict: string;
  inconclusiveReason?: string | null;
  targetHealth?: {
    unmeasurable: boolean;
    reasons: string[];
    warnings: string[];
    base: SideTargetHealthInput | null;
    head: SideTargetHealthInput | null;
  };
  blockedRequests?: {
    patterns: string[];
    defaultsEnabled: boolean;
    baseCount: number;
    headCount: number;
    totalCount: number;
    matchedPatterns: string[];
  };
  ruleParameters: {
    metrics?: Record<
      string,
      {
        tier: string;
        unit: string;
        relThreshold: number;
        absFloor: number;
        regimes: Record<string, string>;
      }
    >;
    clickDefault?: {
      tier: string;
      unit: string;
      relThreshold: number;
      absFloor: number;
      regimes: Record<string, string>;
    };
    confirmExtraPairs: number;
    maxConfirmExtraPairs: number;
    separationAlpha?: number;
    lowLossMaxPct: number;
    maxCpuThrottleRetriesPerSide: number;
  };
  base: {
    flowName: string;
    stepCount?: number;
    requiredPairs: number;
    validPassCount: number;
    totalAttempts: number;
    cpuThrottleRetryCount: number;
    insufficientValidPasses: boolean;
  };
  head: {
    flowName: string;
    stepCount?: number;
    requiredPairs: number;
    validPassCount: number;
    totalAttempts: number;
    cpuThrottleRetryCount: number;
    insufficientValidPasses: boolean;
  };
  environment: {
    preset: {
      name: string;
      schemaVersion: number;
      sourceSchemaVersion?: 1 | 2;
      verified: boolean;
      source: string;
      origin: "builtin" | "custom";
      path: string | null;
      network?: {
        downloadKbps: number;
        uploadKbps: number;
        rttMs: number;
        jitterMs: number;
        packetLossPct: number;
      };
      device?: {
        cpuSlowdown: number;
        memoryMb: number;
        cpus: number;
      };
      fieldProvenance?: {
        network: {
          downloadKbps: { basis: "data" | "assumption"; source: string; notes: string };
          uploadKbps: { basis: "data" | "assumption"; source: string; notes: string };
          rttMs: { basis: "data" | "assumption"; source: string; notes: string };
          jitterMs: { basis: "data" | "assumption"; source: string; notes: string };
          packetLossPct: { basis: "data" | "assumption"; source: string; notes: string };
        };
        device: {
          cpuSlowdown: { basis: "data" | "assumption"; source: string; notes: string };
          memoryMb: { basis: "data" | "assumption"; source: string; notes: string };
          cpus: { basis: "data" | "assumption"; source: string; notes: string };
        };
      };
    };
    shapingMethod: string;
    shapingFallbackReason?: string | null;
    appliedLimits?: {
      memoryMb: number | null;
      cpus: number | null;
      source: string;
    };
    shapingProbe?: {
      expectedRttMs: number;
      expectedDownloadKbps: number;
      shapedRttMs: number | null;
      achievedDownloadKbps: number | null;
    } | null;
    host: {
      cpuModel: string;
      cpuCores: number;
    };
  };
  metrics: CompareMetricInput[];
  lcpDiagnostics?: {
    base: LcpSideDiagnosticsInput;
    head: LcpSideDiagnosticsInput;
  };
  resourceDiff?: ResourceDiffInput;
  phaseTimings?: ComparePhaseTimingsInput;
  passes: ComparePassInput[];
  warnings: string[];
}

const SENSITIVE_QUERY_KEY_RE = /(?:key|token|secret|auth|sig|signature|password)/i;

const KNOWN_CPU_ACRONYMS = new Set([
  "AMD",
  "ARM",
  "CPU",
  "EPYC",
  "IBM",
  "SOC",
]);

function escapeCell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll(/\r?\n/g, " ");
}

export function humanMetricName(metric: string): string {
  switch (metric) {
    case "lcpMs":
      return "LCP";
    case "fcpMs":
      return "FCP";
    case "tbtMs":
      return "TBT (lab)";
    case "totalTransferredKb":
      return "Transferred bytes";
    case "jsHeapPeakMb":
      return "JS heap peak";
    case "longTaskCount":
      return "Long task count";
    case "longTaskTotalMs":
      return "Long task total";
    default:
      if (metric.startsWith("clickToPaintMs.")) {
        return `Click to paint (${metric.slice("clickToPaintMs.".length)})`;
      }
      return metric;
  }
}

export function formatCpuModel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "Unknown CPU";
  // Only normalize strings that look all-uppercase (letters present, no lowercase letters).
  const hasLetters = /[A-Za-z]/.test(trimmed);
  const hasLower = /[a-z]/.test(trimmed);
  if (!hasLetters || hasLower) {
    return trimmed;
  }
  return trimmed
    .split(/(\s+)/)
    .map((part) => {
      if (/^\s+$/.test(part)) return part;
      // Preserve trademark suffixes and model numbers like 8573C, 6973P-C, 9V45, (R), (TM).
      const match = part.match(/^([A-Za-z]+)(\([^)]*\))?$/);
      if (!match) return part;
      const word = match[1]!;
      const suffix = match[2] ?? "";
      if (KNOWN_CPU_ACRONYMS.has(word)) return part;
      return `${word.charAt(0)}${word.slice(1).toLowerCase()}${suffix}`;
    })
    .join("");
}

export function redactUrlQuery(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    let changed = false;
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEY_RE.test(key)) {
        parsed.searchParams.set(key, "REDACTED");
        changed = true;
      }
    }
    if (!changed) return rawUrl;
    return parsed.toString();
  } catch {
    return rawUrl.replace(
      /([?&](?:[^=&]*(?:key|token|secret|auth|sig|signature|password)[^=&]*)=)([^&#]*)/gi,
      "$1REDACTED"
    );
  }
}

function extractPathOnly(rawUrl: string): string {
  try {
    return new URL(rawUrl).pathname || "/";
  } catch {
    return "/(path)";
  }
}

function redactUrlsInText(text: string): string {
  return text.replace(/https?:\/\/[^\s)\]]+/gi, "(URL hidden)");
}

function redactLcpIdentity(identity: string): string {
  return identity.replace(/\(https?:\/\/[^)]+\)/gi, (match) => {
    const inner = match.slice(1, -1);
    return `(${extractPathOnly(inner)})`;
  });
}

function formatRequestedCpuSlowdown(passes: readonly ComparePassInput[]): string {
  const rates = [
    ...new Set(
      passes
        .filter((p) => p.valid && p.cpuThrottle?.requestedRate !== undefined)
        .map((p) => p.cpuThrottle!.requestedRate!)
        .filter((v) => Number.isFinite(v) && v > 0)
    ),
  ].sort((a, b) => a - b);
  if (rates.length === 0) return "n/a";
  return rates.map((r) => `${r}x`).join("/");
}

function formatLimitsLabel(
  limits: NonNullable<CompareResultInput["environment"]["appliedLimits"]>
): string {
  if (limits.source === "none" || (limits.memoryMb === null && limits.cpus === null)) {
    return "unlimited (no cgroup limit detected)";
  }
  const mem = limits.memoryMb === null ? "`unlimited`" : `\`${limits.memoryMb} MB\``;
  const cpus = limits.cpus === null ? "`unlimited`" : `\`${limits.cpus}\``;
  return `${mem} RAM, ${cpus} CPUs`;
}

function formatUtcTimestamp(iso: string | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return `${new Date(ms).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

function fmtNum(val: number | null, unit: string): string {
  if (val === null || !Number.isFinite(val)) return "n/a";
  if (unit === "count") return `${val.toFixed(0)} count`;
  return `${val.toFixed(1)} ${unit}`;
}

function fmtDeltaAbs(val: number | null, unit: string): string {
  if (val === null || !Number.isFinite(val)) return "n/a";
  const sign = val >= 0 ? "+" : "";
  if (unit === "count") return `${sign}${val.toFixed(0)}`;
  return `${sign}${val.toFixed(1)} ${unit}`;
}

function fmtDeltaPct(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return "n/a";
  return `${val >= 0 ? "+" : ""}${val.toFixed(1)}%`;
}

function fmtFlagRule(metric: CompareMetricInput): string {
  const pct = `${Math.round(metric.relativeThreshold * 100)}%`;
  const floor =
    metric.unit === "count" ? `${metric.floor}` : `${metric.floor} ${metric.unit}`;
  return `>${pct} and >${floor}${metric.confirmRequired ? " (confirm)" : ""}`;
}

function fmtRange(
  spread: { min: number | null; median: number | null; max: number | null },
  unit: string,
  includeMedian: boolean
): string {
  if (spread.min === null || spread.max === null) return "n/a";
  if (unit === "count") {
    return includeMedian && spread.median !== null
      ? `${spread.min.toFixed(0)} / ${spread.median.toFixed(0)} / ${spread.max.toFixed(0)}`
      : `${spread.min.toFixed(0)}–${spread.max.toFixed(0)}`;
  }
  return includeMedian && spread.median !== null
    ? `${spread.min.toFixed(1)} / ${spread.median.toFixed(1)} / ${spread.max.toFixed(1)} ${unit}`
    : `${spread.min.toFixed(1)}–${spread.max.toFixed(1)} ${unit}`;
}

function computeMedian(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function medianEffectiveCpuSlowdown(
  passes: readonly ComparePassInput[],
  side: "base" | "head"
): string {
  const effs = passes
    .filter((p) => p.side === side && p.valid && p.cpuThrottle)
    .map((p) => {
      const pre = p.cpuThrottle?.preEffectiveSlowdown ?? null;
      const post = p.cpuThrottle?.postEffectiveSlowdown ?? null;
      if (pre !== null && post !== null) return (pre + post) / 2;
      return pre ?? post;
    })
    .filter((v): v is number => v !== null && Number.isFinite(v) && v > 0);
  const med = computeMedian(effs);
  return med === null ? "n/a" : `${med.toFixed(2)}x`;
}

function displayVerdict(
  metric: CompareMetricInput,
  overallVerdict: string,
  lossRegime: string
): string {
  if (overallVerdict === "UNMEASURABLE") {
    return metric.tier === "informational" ? "Informational" : "No verdict (unmeasurable)";
  }
  if (lossRegime === "resilience") {
    return "No verdict (resilience)";
  }
  if (overallVerdict === "INCONCLUSIVE") {
    if (metric.tier === "informational") return "Informational";
    return "Inconclusive";
  }
  switch (metric.finalVerdict) {
    case "UNCHANGED":
      return "No significant change";
    case "REGRESSION":
      return "Possible regression";
    case "IMPROVEMENT":
      return "Possible improvement";
    case "UNCONFIRMED (within noise)":
    case "UNCONFIRMED (noise)":
      return "Not distinguishable from noise";
    case "INCONCLUSIVE":
      return "Inconclusive";
    case "NO_VERDICT":
      return "No verdict";
    default:
      return metric.finalVerdict;
  }
}

function formatHeadlineMetricPhrase(m: CompareMetricInput): string {
  const name = humanMetricName(m.metric);
  const abs = fmtDeltaAbs(m.deltaAbs, m.unit);
  const pct = fmtDeltaPct(m.deltaPct);
  if (m.deltaPct === null || !Number.isFinite(m.deltaPct)) {
    return `${name} ${abs}`;
  }
  return `${name} ${abs} (${pct})`;
}

function buildHeadline(
  compare: CompareResultInput,
  showUrls: boolean
): {
  heading: string;
  subline: string | null;
} {
  const ov = compare.overallVerdict;
  if (ov === "UNMEASURABLE") {
    const reasons = compare.targetHealth?.reasons ?? [];
    const reasonText =
      reasons.length > 0
        ? reasons.map((r) => (showUrls ? r : redactUrlsInText(r))).join(" ")
        : "One or both targets failed the health check (non-2xx status, cross-site redirect, or empty document).";
    return {
      heading: "## VitalTest: Target could not be measured (no verdicts)",
      subline: `Advisory only — ${reasonText}`,
    };
  }
  if (compare.lossRegime === "resilience" || ov === "RESILIENCE_ONLY") {
    return {
      heading: "## VitalTest: Resilience profile (no verdicts)",
      subline:
        "This preset is a **resilience profile** (>1% packet loss): run-to-run variation is too high for reliable median diffing, so no regression verdicts are emitted. Inspect min, median, and max per side below.",
    };
  }
  if (ov === "INCONCLUSIVE") {
    const validTotal = compare.base.validPassCount + compare.head.validPassCount;
    const reqTotal = compare.base.requiredPairs + compare.head.requiredPairs;
    const rawSub =
      compare.inconclusiveReason ??
      `base ${compare.base.validPassCount}/${compare.base.requiredPairs}, head ${compare.head.validPassCount}/${compare.head.requiredPairs} valid passes.`;
    return {
      heading: `## VitalTest: Inconclusive: only ${validTotal} of ${reqTotal} passes were valid`,
      subline: showUrls ? rawSub : redactUrlsInText(rawSub),
    };
  }
  if (ov === "REGRESSION" || ov === "IMPROVEMENT") {
    const targetVerdict = ov;
    const matched = compare.metrics
      .filter((m) => m.tier !== "informational" && m.finalVerdict === targetVerdict)
      .sort((a, b) => Math.abs(b.deltaPct ?? 0) - Math.abs(a.deltaPct ?? 0));
    const shown = matched.slice(0, MAX_HEADLINE_METRICS).map(formatHeadlineMetricPhrase);
    const extra = matched.length - shown.length;
    const listText =
      shown.length === 0
        ? "see table"
        : extra > 0
          ? `${shown.join(", ")} and ${extra} more`
          : shown.join(", ");
    const prefix =
      targetVerdict === "REGRESSION"
        ? "Possible regression"
        : "Improvement detected";
    return {
      heading: `## VitalTest: ${prefix}: ${listText}`,
      subline:
        targetVerdict === "REGRESSION"
          ? "Advisory only — this report does not block merging."
          : "Advisory only — measured in the same job in alternating ABBA order.",
    };
  }
  if (ov === "UNCONFIRMED (within noise)" || ov === "UNCONFIRMED (noise)") {
    const unconf = compare.metrics
      .filter(
        (m) =>
          m.tier !== "informational" &&
          (m.finalVerdict === "UNCONFIRMED (within noise)" ||
            m.finalVerdict === "UNCONFIRMED (noise)")
      )
      .sort((a, b) => Math.abs(b.deltaPct ?? 0) - Math.abs(a.deltaPct ?? 0));
    const lead = unconf[0];
    if (lead) {
      const pct = lead.deltaPct !== null ? `${fmtDeltaPct(lead.deltaPct)} ` : "";
      const name = humanMetricName(lead.metric);
      const more =
        unconf.length > 1 ? ` (plus ${unconf.length - 1} other metric${unconf.length - 1 === 1 ? "" : "s"})` : "";
      return {
        heading: `## VitalTest: A ${pct}${name} difference was seen${more}, but could not be told apart from this page's run-to-run variation.`,
        subline:
          "Advisory only — extra confirmation passes were run and the distributions still overlapped.",
      };
    }
    return {
      heading:
        "## VitalTest: A difference was seen, but could not be told apart from this page's run-to-run variation.",
      subline:
        "Advisory only — extra confirmation passes were run and the distributions still overlapped.",
    };
  }
  return {
    heading: "## VitalTest: No significant change detected",
    subline: "No metric crossed its flag rule.",
  };
}

function isInternalContainerUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === "base" || host === "head" || host === "probe";
  } catch {
    return false;
  }
}

function deriveRepoUrl(ctx: CompareContextInput | undefined): string | null {
  if (!ctx) return null;
  if (ctx.repoUrl && ctx.repoUrl.trim().length > 0) {
    return ctx.repoUrl.trim().replace(/\/+$/, "");
  }
  if (ctx.runUrl) {
    const match = ctx.runUrl.match(/^(https?:\/\/[^/]+\/[^/]+\/[^/]+)\/actions\/runs\/\d+/);
    if (match?.[1]) return match[1];
  }
  return null;
}

function formatCommitRef(
  rawRef: string,
  repoUrl: string | null,
  showUrls: boolean
): string {
  const trimmed = rawRef.trim();
  const isSha = /^[0-9a-f]{7,40}$/i.test(trimmed);
  const display = isSha ? trimmed.slice(0, 7) : trimmed;
  if (isSha && repoUrl && showUrls) {
    return `[\`${display}\`](${repoUrl}/commit/${trimmed})`;
  }
  return `\`${escapeCell(display)}\``;
}

function buildRunContextLine(
  compare: CompareResultInput,
  showUrls: boolean
): string | null {
  const ctx = compare.context;
  const repoUrl = deriveRepoUrl(ctx);
  const parts: string[] = [];

  const formatSide = (
    side: "base" | "head",
    label: string | undefined,
    url: string | undefined,
    ref: string | undefined
  ): string | null => {
    const refPart = ref ? formatCommitRef(ref, repoUrl, showUrls) : null;
    if (label && label.trim().length > 0) {
      // If label already embeds the short ref (e.g. "static build of abc1234"), avoid duplicating it.
      const cleanLabel = escapeCell(label.trim());
      const shortRef = ref && /^[0-9a-f]{7,40}$/i.test(ref.trim()) ? ref.trim().slice(0, 7) : null;
      if (shortRef && cleanLabel.includes(shortRef) && ref && repoUrl && showUrls) {
        return `${side} ${cleanLabel.replace(shortRef, `[\`${shortRef}\`](${repoUrl}/commit/${ref.trim()})`)}`;
      }
      if (refPart && !(shortRef && cleanLabel.includes(shortRef))) {
        return `${side} ${cleanLabel} (${refPart})`;
      }
      return `${side} ${cleanLabel}`;
    }
    if (url) {
      if (!showUrls) {
        return refPart ? `${side} URL (hidden) (${refPart})` : `${side} URL (hidden)`;
      }
      if (isInternalContainerUrl(url)) {
        return refPart ? `${side} (${refPart})` : `${side} (static build)`;
      }
      const safe = `\`${escapeCell(redactUrlQuery(url))}\``;
      return refPart ? `${side} ${safe} (${refPart})` : `${side} ${safe}`;
    }
    if (refPart) return `${side} (${refPart})`;
    return null;
  };

  const basePart = formatSide("base", ctx?.baseLabel, ctx?.baseUrl, ctx?.baseRef);
  const headPart = formatSide("head", ctx?.headLabel, ctx?.headUrl, ctx?.headRef);
  if (basePart) parts.push(basePart);
  if (headPart) parts.push(headPart);

  const isSingleGoto =
    compare.head.stepCount === 1 ||
    compare.base.stepCount === 1 ||
    Boolean(ctx?.flowName?.startsWith("url:"));
  if (isSingleGoto) {
    if (ctx?.baseUrl || ctx?.headUrl || ctx?.baseLabel || ctx?.headLabel || ctx?.flowName) {
      parts.push("flow `page load`");
    }
  } else if (ctx?.flowName) {
    if (!showUrls && /https?:\/\//i.test(ctx.flowName)) {
      parts.push("flow URL (hidden)");
    } else {
      parts.push(`flow \`${escapeCell(ctx.flowName)}\``);
    }
  }

  parts.push(`preset \`${escapeCell(compare.environment.preset.name)}\``);
  if (ctx?.runUrl) {
    if (showUrls) {
      parts.push(`[workflow run](${redactUrlQuery(ctx.runUrl)})`);
    } else {
      parts.push("workflow run (hidden)");
    }
  }
  const utc = formatUtcTimestamp(compare.timestamp);
  if (utc) {
    parts.push(utc);
  }

  return parts.length > 0 ? `**Run:** ${parts.join(" · ")}` : null;
}

function buildVerdictTable(compare: CompareResultInput): string {
  const verdictMetrics = compare.metrics.filter((m) => m.tier !== "informational");
  const isResilience =
    compare.lossRegime === "resilience" || compare.overallVerdict === "RESILIENCE_ONLY";

  const lines: string[] = [];
  if (isResilience) {
    lines.push(
      "| Metric | Base min / med / max | Head min / med / max | Status |"
    );
    lines.push("|---|---|---|---|");
    for (const m of verdictMetrics) {
      lines.push(
        `| ${escapeCell(humanMetricName(m.metric))} | ${fmtRange(m.baseSpread, m.unit, true)} | ${fmtRange(m.headSpread, m.unit, true)} | No verdict (resilience) |`
      );
    }
    return lines.join("\n");
  }

  lines.push(
    "| Metric | Base median | Head median | Δ abs | Δ % | Verdict | Flags at | p-value | Base min–max | Head min–max |"
  );
  lines.push("|---|---:|---:|---:|---:|---|---|---:|---|---|");
  for (const m of verdictMetrics) {
    const suppressDelta =
      compare.overallVerdict === "INCONCLUSIVE" ||
      compare.overallVerdict === "UNMEASURABLE" ||
      m.finalVerdict === "INCONCLUSIVE" ||
      m.finalVerdict === "NO_VERDICT";
    const deltaAbsStr = suppressDelta ? "n/a" : fmtDeltaAbs(m.deltaAbs, m.unit);
    const deltaPctStr = suppressDelta ? "n/a" : fmtDeltaPct(m.deltaPct);
    const showPValue =
      compare.confirmOnFlagTriggered &&
      !suppressDelta &&
      m.pValue !== undefined &&
      m.pValue !== null;
    const pStr = showPValue ? m.pValue!.toFixed(4) : "—";
    lines.push(
      `| ${escapeCell(humanMetricName(m.metric))} | ${fmtNum(m.baseMedian, m.unit)} | ${fmtNum(m.headMedian, m.unit)} | ${deltaAbsStr} | ${deltaPctStr} | ${escapeCell(displayVerdict(m, compare.overallVerdict, compare.lossRegime))} | ${escapeCell(fmtFlagRule(m))} | ${pStr} | ${fmtRange(m.baseSpread, m.unit, false)} | ${fmtRange(m.headSpread, m.unit, false)} |`
    );
  }
  return lines.join("\n");
}

function buildUnverifiedBytesNote(
  compare: CompareResultInput,
  showUrls: boolean
): string {
  if (
    compare.overallVerdict === "UNMEASURABLE" ||
    compare.overallVerdict === "INCONCLUSIVE" ||
    compare.lossRegime === "resilience"
  ) {
    return "";
  }
  const bytesMetric = compare.metrics.find((m) => m.metric === "totalTransferredKb");
  if (!bytesMetric || bytesMetric.finalVerdict !== "NO_VERDICT") {
    return "";
  }
  const mismatches = compare.passes.filter(
    (p) => p.valid && p.transferReconciliation?.status === "MISMATCH"
  );
  if (mismatches.length === 0) return "";

  const sides = [...new Set(mismatches.map((p) => p.side))].sort();
  const sideLabel = sides.length === 2 ? "base and head" : sides[0]!;
  const deltas = mismatches
    .map((p) => {
      const r = p.transferReconciliation!;
      if (r.harKb === null) return null;
      return Math.abs(r.cdpKb - r.harKb);
    })
    .filter((v): v is number => v !== null && Number.isFinite(v));
  const medDelta = computeMedian(deltas);
  const gapStr =
    medDelta !== null ? `${medDelta.toFixed(1)} KB of traffic` : "transfer bytes";
  const unmeasuredUrls = [
    ...new Set(
      mismatches.flatMap((p) =>
        (p.transferReconciliation?.unmeasured ?? [])
          .map((u) => u.url)
          .filter((u) => Boolean(u))
      )
    ),
  ].slice(0, 5);
  const urlSuffix =
    unmeasuredUrls.length > 0
      ? ` Unmatched URL(s): ${unmeasuredUrls
          .map((u) => `\`${escapeCell(showUrls ? redactUrlQuery(u) : extractPathOnly(u))}\``)
          .join(", ")}.`
      : "";

  return `> **Why Transferred bytes has no verdict:** Transfer accounting did not match on ${sideLabel}: ${gapStr} could not be attributed (often a preview-platform widget or a cross-origin/inline frame).${urlSuffix}`;
}

function buildBlockedRequestsNote(compare: CompareResultInput): string {
  const br = compare.blockedRequests;
  if (!br || br.totalCount <= 0) return "";
  const shownPatterns =
    br.matchedPatterns.length > 0 ? br.matchedPatterns : br.patterns;
  return `Blocked ${br.totalCount} request(s) on both sides: ${shownPatterns
    .map((p) => `\`${escapeCell(p)}\``)
    .join(", ")}.`;
}

function buildTargetHealthDetails(
  compare: CompareResultInput,
  showUrls: boolean
): string {
  const th = compare.targetHealth;
  if (!th || (!th.base && !th.head)) return "";
  const isOpen = th.unmeasurable || th.warnings.length > 0;
  const openTag = isOpen ? "<details open>" : "<details>";
  const fmtSideRow = (label: string, s: SideTargetHealthInput | null) => {
    if (!s) return `| ${label} | n/a | n/a | n/a | n/a |`;
    const urlText = showUrls
      ? `\`${escapeCell(redactUrlQuery(s.finalUrl))}\``
      : "(URL hidden)";
    const titleText = s.title ? escapeCell(s.title) : "_(empty)_";
    const bytesText =
      s.documentBytes !== null ? `${s.documentBytes} B` : "n/a";
    return `| ${label} | ${s.status ?? "n/a"} | ${urlText} | ${bytesText} | ${titleText} |`;
  };
  return [
    openTag,
    "<summary>Target health</summary>",
    "",
    "| Side | HTTP status | Final URL | Document size | Title |",
    "|---|---:|---|---:|---|",
    fmtSideRow("base", th.base),
    fmtSideRow("head", th.head),
    "",
    "</details>",
  ].join("\n");
}

function buildResourceDiffDetails(
  compare: CompareResultInput,
  showUrls: boolean
): string {
  const diff = compare.resourceDiff;
  if (!diff) return "";

  const bytesMetric = compare.metrics.find((m) => m.metric === "totalTransferredKb");
  const isOpen =
    bytesMetric?.finalVerdict === "REGRESSION" ||
    bytesMetric?.finalVerdict === "IMPROVEMENT";

  const openTag = isOpen ? "<details open>" : "<details>";
  const summaryCount = diff.rows.length > 0 ? ` (${diff.rows.length})` : "";
  const lines: string[] = [];
  lines.push(openTag);
  lines.push(`<summary>What changed in requests${summaryCount}</summary>`);
  lines.push("");

  if (diff.rows.length === 0) {
    lines.push(
      `No request changed by ${diff.thresholdKb} KB or more across the counted passes.`
    );
  } else {
    lines.push("| Request | Type | Change | Base median | Head median | Δ |");
    lines.push("|---|---|---|---:|---:|---:|");
    for (const r of diff.rows) {
      const sign = r.deltaKb >= 0 ? "+" : "";
      let requestLabel: string;
      if (r.url.startsWith("(site)")) {
        requestLabel = `${r.method} ${r.url.slice("(site)".length) || "/"}`;
      } else if (showUrls && !isInternalContainerUrl(r.url)) {
        requestLabel = r.key;
      } else {
        requestLabel = `${r.method} ${extractPathOnly(r.url)}`;
      }
      lines.push(
        `| \`${escapeCell(requestLabel)}\` | ${escapeCell(r.resourceType)} | ${r.label} | ${r.baseMedianKb.toFixed(1)} KB | ${r.headMedianKb.toFixed(1)} KB | ${sign}${r.deltaKb.toFixed(1)} KB |`
      );
    }
  }
  lines.push("");
  const keyRuleNote = showUrls
    ? "Grouped by method + path; the page's own origin is treated as the same site on both sides (moved resources appear as removed + new; query string dropped)."
    : "Grouped by method + path; the page's own origin is treated as the same site on both sides (third-party origins and query strings hidden; moved resources appear as removed + new).";
  lines.push(
    `_${keyRuleNote} Per-side median across valid passes (base=${diff.baseValidPasses}, head=${diff.headValidPasses}); missing entries count as 0. Entries without sizes and non-network schemes (blob:, data:, etc.) are ignored. Showing up to ${diff.maxRows} rows with |Δ| >= ${diff.thresholdKb} KB._`
  );
  lines.push("");
  lines.push("</details>");
  return lines.join("\n");
}

function buildInformationalDetails(
  compare: CompareResultInput,
  showUrls: boolean
): string {
  const infoMetrics = compare.metrics.filter((m) => m.tier === "informational");
  const parts: string[] = [];
  parts.push("<details>");
  parts.push("<summary>Informational metrics &amp; LCP diagnostics</summary>");
  parts.push("");

  if (infoMetrics.length > 0) {
    parts.push("| Metric | Key | Base median | Head median | Δ abs | Δ % | Base min–max | Head min–max |");
    parts.push("|---|---|---:|---:|---:|---:|---|---|");
    for (const m of infoMetrics) {
      parts.push(
        `| ${escapeCell(humanMetricName(m.metric))} | \`${escapeCell(m.metric)}\` | ${fmtNum(m.baseMedian, m.unit)} | ${fmtNum(m.headMedian, m.unit)} | ${fmtDeltaAbs(m.deltaAbs, m.unit)} | ${fmtDeltaPct(m.deltaPct)} | ${fmtRange(m.baseSpread, m.unit, false)} | ${fmtRange(m.headSpread, m.unit, false)} |`
      );
    }
    parts.push("");
  }

  if (compare.lcpDiagnostics) {
    const b = compare.lcpDiagnostics.base;
    const h = compare.lcpDiagnostics.head;
    parts.push("**LCP breakdown (medians, informational only)**");
    parts.push("");
    parts.push(
      "| Side | TTFB | Resource load delay | Request queue | Resource load duration | Element render delay | Distinct elements | Changed passes |"
    );
    parts.push("|---|---:|---:|---:|---:|---:|---:|---:|");
    parts.push(
      `| base | ${fmtNum(b.ttfbMs, "ms")} | ${fmtNum(b.resourceLoadDelayMs, "ms")} | ${fmtNum(b.requestQueueMs ?? null, "ms")} | ${fmtNum(b.resourceLoadDurationMs, "ms")} | ${fmtNum(b.elementRenderDelayMs, "ms")} | ${b.distinctElements} | ${b.changedPasses} |`
    );
    parts.push(
      `| head | ${fmtNum(h.ttfbMs, "ms")} | ${fmtNum(h.resourceLoadDelayMs, "ms")} | ${fmtNum(h.requestQueueMs ?? null, "ms")} | ${fmtNum(h.resourceLoadDurationMs, "ms")} | ${fmtNum(h.elementRenderDelayMs, "ms")} | ${h.distinctElements} | ${h.changedPasses} |`
    );
    if (b.identities.length > 0 || h.identities.length > 0) {
      const fmtId = (id: string) => {
        const shouldHideOrigin =
          !showUrls || /https?:\/\/(?:base|head|probe)(?::\d+)?\//i.test(id);
        return `\`${escapeCell(shouldHideOrigin ? redactLcpIdentity(id) : id)}\``;
      };
      parts.push("");
      parts.push(
        `- Base LCP element(s): ${b.identities.map(fmtId).join(", ") || "n/a"}`
      );
      parts.push(
        `- Head LCP element(s): ${h.identities.map(fmtId).join(", ") || "n/a"}`
      );
    }
    parts.push("");
  }

  parts.push("</details>");
  return parts.join("\n");
}

function buildHowToReadDetails(compare: CompareResultInput): string {
  const rp = compare.ruleParameters;
  const confirmText = compare.confirmOnFlagTriggered
    ? `Yes (+${compare.confirmExtraPairsRun} extra alternating pairs were run after round 1).`
    : "No (round 1 only; no metric crossed its flag rule).";
  const alphaStr =
    rp.separationAlpha !== undefined
      ? String(rp.separationAlpha)
      : "not recorded (legacy run)";

  const lines: string[] = [];
  lines.push("<details>");
  lines.push("<summary>How to read this</summary>");
  lines.push("");
  lines.push("- **Advisory only:** this report does not block merging in v1.");
  lines.push(
    `- **Design:** ${compare.base.requiredPairs} counted pass(es) per side (base/head), measured in alternating ABBA order inside the same job.`
  );
  lines.push(`- **Confirm round:** ${confirmText}`);
  lines.push(
    `- **Separation threshold (alpha):** \`${alphaStr}\` (Mann-Whitney U test on combined passes after confirm round).`
  );
  lines.push(
    `- **Low-loss boundary:** \`${rp.lowLossMaxPct}%\` packet loss (above this is resilience-only, no verdicts).`
  );
  lines.push("");
  lines.push("**Rule parameters from `compare.json`:**");
  for (const m of compare.metrics) {
    if (m.tier === "informational") continue;
    lines.push(
      `- ${escapeCell(humanMetricName(m.metric))} (\`${escapeCell(m.metric)}\`): relative > \`${Math.round(m.relativeThreshold * 100)}%\` and absolute > \`${m.floor} ${m.unit}\`${m.confirmRequired ? " (confirm required under low loss)" : ""}`
    );
  }
  lines.push("");
  lines.push("**LCP breakdown definitions (informational only):**");
  lines.push("- **TTFB:** `navigation.responseStart`.");
  lines.push(
    "- **Resource load delay:** `max(0, resource.startTime - TTFB)` (discovery/parse delay; note `web-vitals` `onLCP` folds queueing into `resourceLoadDelay` when `Timing-Allow-Origin` exposes `requestStart`)."
  );
  lines.push(
    "- **Request queue:** `max(0, effectiveRequestStart - resource.startTime)` where `effectiveRequestStart = requestStart || startTime` (connection/stream queueing; `0` when `requestStart` is unavailable)."
  );
  lines.push(
    "- **Resource load duration:** `max(0, resource.responseEnd - effectiveRequestStart)` (matches `web-vitals` `onLCP` fallback when `requestStart` is `0`)."
  );
  lines.push("- **Element render delay:** `max(0, LCP - resource.responseEnd)` (or `LCP - TTFB` for text LCP).");
  lines.push(
    "- HAR timings are **not** guaranteed to agree with these parts: Playwright's HAR omits `timings.blocked` and folds pre-`requestStart` queueing into `timings.receive`."
  );
  lines.push("");
  lines.push("</details>");
  return lines.join("\n");
}

function buildEnvironmentLine(
  compare: CompareResultInput,
  showUrls: boolean
): string {
  const env = compare.environment;
  const shapingLabel =
    env.shapingMethod === "netem"
      ? "`netem`"
      : `\`${env.shapingMethod}\` (**not kernel netem** — fallback or unshaped; jitter/loss may not apply)`;
  const requested = formatRequestedCpuSlowdown(compare.passes);
  const baseEff = medianEffectiveCpuSlowdown(compare.passes, "base");
  const headEff = medianEffectiveCpuSlowdown(compare.passes, "head");
  const replaced =
    compare.base.cpuThrottleRetryCount + compare.head.cpuThrottleRetryCount;
  const rawFallback = env.shapingFallbackReason
    ? showUrls
      ? env.shapingFallbackReason
      : redactUrlsInText(env.shapingFallbackReason)
    : null;
  const fallbackNote = rawFallback
    ? ` Fallback reason: ${escapeCell(rawFallback)}.`
    : "";
  const cpuDisplay = formatCpuModel(env.host.cpuModel);

  return `**Environment:** shaping=${shapingLabel} · CPU slowdown: requested \`${requested}\`, effective median base \`${baseEff}\`, head \`${headEff}\` · invalid passes replaced: \`${replaced}\` (base ${compare.base.cpuThrottleRetryCount}, head ${compare.head.cpuThrottleRetryCount}) · CPU: \`${escapeCell(cpuDisplay)}\` · preset: \`${escapeCell(env.preset.name)}\`.${fallbackNote}`;
}

function shortSourceLabel(source: string): string {
  const trimmed = source.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("TRAI")) return "TRAI MySpeed";
  const firstComma = trimmed.indexOf(",");
  return firstComma > 0 ? trimmed.slice(0, firstComma).trim() : trimmed;
}

function formatBasisPhrase(field: { basis: "data" | "assumption"; source: string }): string {
  const label = shortSourceLabel(field.source);
  if (field.basis === "data") {
    return label ? `${escapeCell(label)} (data)` : "data";
  }
  return label ? `${escapeCell(label)} (assumption)` : "assumption";
}

function hasTraiSource(preset: CompareResultInput["environment"]["preset"]): boolean {
  if (preset.source.trim().startsWith("TRAI")) return true;
  if (preset.fieldProvenance) {
    const allFields = [
      ...Object.values(preset.fieldProvenance.network),
      ...Object.values(preset.fieldProvenance.device),
    ];
    if (allFields.some((f) => f.source.trim().startsWith("TRAI"))) return true;
  }
  return false;
}

function buildPerFieldProvenanceLine(
  preset: CompareResultInput["environment"]["preset"]
): string | null {
  const fp = preset.fieldProvenance;
  const net = preset.network;
  if (!fp || !net) return null;

  const segments: string[] = [];
  const dlLabel = formatBasisPhrase(fp.network.downloadKbps);
  const ulLabel = formatBasisPhrase(fp.network.uploadKbps);
  if (dlLabel === ulLabel) {
    segments.push(`Download ${net.downloadKbps} kbps / upload ${net.uploadKbps} kbps: ${dlLabel}.`);
  } else {
    segments.push(`Download ${net.downloadKbps} kbps: ${dlLabel}.`);
    segments.push(`Upload ${net.uploadKbps} kbps: ${ulLabel}.`);
  }

  segments.push(`RTT ${net.rttMs} ms: ${formatBasisPhrase(fp.network.rttMs)}.`);

  if (net.jitterMs === 0 && net.packetLossPct === 0) {
    segments.push("Jitter/loss: none applied.");
  } else {
    const jl: string[] = [];
    if (net.jitterMs === 0) {
      jl.push("jitter none");
    } else {
      jl.push(`jitter ${net.jitterMs} ms (${formatBasisPhrase(fp.network.jitterMs)})`);
    }
    if (net.packetLossPct === 0) {
      jl.push("loss none");
    } else {
      jl.push(`loss ${net.packetLossPct}% (${formatBasisPhrase(fp.network.packetLossPct)})`);
    }
    segments.push(`Jitter/loss: ${jl.join(", ")}.`);
  }

  if (preset.device) {
    segments.push(
      `CPU slowdown ${preset.device.cpuSlowdown}x: ${formatBasisPhrase(fp.device.cpuSlowdown)}.`
    );
  }

  if (preset.sourceSchemaVersion === 1) {
    segments.push("(Legacy schemaVersion 1 preset — all fields treated as assumptions.)");
  }
  return segments.join(" ");
}

function buildAssumptionsFooter(compare: CompareResultInput): string {
  const env = compare.environment;
  const preset = env.preset;
  const limits = env.appliedLimits;
  const probe = env.shapingProbe;
  const trimmedSource = preset.source.trim();
  const lines: string[] = [];

  lines.push("---");
  const presetMeta: string[] = [`origin: \`${preset.origin}\``];
  if (trimmedSource.length > 0 && !preset.fieldProvenance) {
    presetMeta.push(`source: ${escapeCell(trimmedSource)}`);
  }
  const presetParts: string[] = [
    `preset \`${escapeCell(preset.name)}\` (${presetMeta.join(", ")})`,
  ];
  if (limits) {
    presetParts.push(`limits: ${formatLimitsLabel(limits)}`);
  }
  if (probe) {
    presetParts.push(
      `target: \`${probe.expectedDownloadKbps} kbps\` down, \`${probe.expectedRttMs} ms\` RTT`
    );
  }
  lines.push(`**Assumptions & limits:** ${presetParts.join(" · ")}.`);

  const perFieldLine = buildPerFieldProvenanceLine(preset);
  if (perFieldLine) {
    lines.push(perFieldLine);
  } else if (!preset.verified) {
    lines.push(
      "The network numbers in this preset are assumptions or placeholders, not values measured from public data."
    );
  }
  if (hasTraiSource(preset)) {
    lines.push(`Attribution: ${TRAI_ATTRIBUTION_TEXT}`);
  }
  lines.push(
    "Does **not** emulate real Android device thermal throttling or OEM memory killers; CPU slowdown is a multiplier on the runner CPU, so CPU-bound timings vary with host speed. TBT (lab) and scripted click-to-paint are lab proxies for INP, not INP itself."
  );
  return lines.join("\n");
}

function assemble(sections: readonly string[]): string {
  return `${sections.filter((s) => s.length > 0).join("\n\n")}\n`;
}

export function renderComment(
  compare: CompareResultInput,
  options: RenderCommentOptions = {}
): string {
  const showUrls = options.showUrls ?? true;
  const { heading, subline } = buildHeadline(compare, showUrls);
  const runContext = buildRunContextLine(compare, showUrls);
  const headlineBlock = [heading, runContext, subline]
    .filter((s): s is string => Boolean(s))
    .join("\n\n");
  const targetWarningBanner =
    !compare.targetHealth?.unmeasurable &&
    compare.targetHealth?.warnings &&
    compare.targetHealth.warnings.length > 0
      ? compare.targetHealth.warnings
          .map(
            (w) =>
              `> **Target warning:** ${escapeCell(showUrls ? w : redactUrlsInText(w))}`
          )
          .join("\n")
      : "";
  const verdictTable = buildVerdictTable(compare);
  const unverifiedBytesNote = buildUnverifiedBytesNote(compare, showUrls);
  const blockedNote = buildBlockedRequestsNote(compare);
  const targetHealthDetails = buildTargetHealthDetails(compare, showUrls);
  const lcpAttributionBlock = formatLcpAttributionMarkdown(compare);
  const envLine = buildEnvironmentLine(compare, showUrls);
  let resourceDiffBlock = buildResourceDiffDetails(compare, showUrls);
  let infoDetails = buildInformationalDetails(compare, showUrls);
  let howToRead = buildHowToReadDetails(compare);
  const footer = buildAssumptionsFooter(compare);

  let warningsBlock = "";
  if (compare.warnings.length > 0) {
    warningsBlock = [
      "<details>",
      `<summary>Warnings (${compare.warnings.length})</summary>`,
      "",
      ...compare.warnings.map(
        (w) => `- ${escapeCell(showUrls ? w : redactUrlsInText(w))}`
      ),
      "",
      "</details>",
    ].join("\n");
  }

  let output = assemble([
    REPORT_MARKER,
    headlineBlock,
    targetWarningBanner,
    verdictTable,
    unverifiedBytesNote,
    blockedNote,
    lcpAttributionBlock,
    resourceDiffBlock,
    targetHealthDetails,
    envLine,
    infoDetails,
    howToRead,
    warningsBlock,
    footer,
  ]);

  if (output.length > MAX_COMMENT_CHARS) {
    infoDetails = [
      "<details>",
      "<summary>Informational metrics &amp; LCP diagnostics (truncated)</summary>",
      "",
      "_Informational details truncated to keep this comment under GitHub's 65,536-character limit._",
      "",
      "</details>",
    ].join("\n");
    output = assemble([
      REPORT_MARKER,
      headlineBlock,
      verdictTable,
      lcpAttributionBlock,
      resourceDiffBlock,
      envLine,
      infoDetails,
      howToRead,
      warningsBlock,
      footer,
    ]);
  }

  if (output.length > MAX_COMMENT_CHARS && resourceDiffBlock.length > 0) {
    resourceDiffBlock = [
      "<details>",
      "<summary>What changed in requests (truncated)</summary>",
      "",
      "_Request diff truncated to keep this comment under GitHub's 65,536-character limit._",
      "",
      "</details>",
    ].join("\n");
    output = assemble([
      REPORT_MARKER,
      headlineBlock,
      verdictTable,
      lcpAttributionBlock,
      resourceDiffBlock,
      envLine,
      infoDetails,
      howToRead,
      warningsBlock,
      footer,
    ]);
  }

  if (output.length > MAX_COMMENT_CHARS && warningsBlock.length > 0) {
    warningsBlock = [
      "<details>",
      `<summary>Warnings (${compare.warnings.length}, truncated)</summary>`,
      "",
      "_Warnings truncated to keep this comment under GitHub's 65,536-character limit._",
      "",
      "</details>",
    ].join("\n");
    output = assemble([
      REPORT_MARKER,
      headlineBlock,
      verdictTable,
      lcpAttributionBlock,
      resourceDiffBlock,
      envLine,
      infoDetails,
      howToRead,
      warningsBlock,
      footer,
    ]);
  }

  if (output.length > MAX_COMMENT_CHARS) {
    howToRead =
      "_How-to-read details truncated to keep this comment under GitHub's 65,536-character limit._";
    output = assemble([
      REPORT_MARKER,
      headlineBlock,
      verdictTable,
      lcpAttributionBlock,
      resourceDiffBlock,
      envLine,
      infoDetails,
      howToRead,
      warningsBlock,
      footer,
    ]);
  }

  if (output.length > MAX_COMMENT_CHARS) {
    const suffix = "\n\n_Report truncated to fit GitHub's comment size limit._\n";
    output = `${output.slice(0, MAX_COMMENT_CHARS - suffix.length)}${suffix}`;
  }

  return output;
}
