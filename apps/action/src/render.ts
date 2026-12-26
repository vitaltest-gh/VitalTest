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

import { TRAI_ATTRIBUTION_TEXT } from "./traiAttribution.js";

export const REPORT_MARKER = "<!-- vitaltest-pr-report -->";
export const MAX_COMMENT_CHARS = 60_000;
const MAX_HEADLINE_METRICS = 3;

export type MetricUnit = "ms" | "KB" | "MB" | "count";

export interface CompareContextInput {
  baseUrl?: string;
  headUrl?: string;
  baseRef?: string;
  headRef?: string;
  flowName?: string;
  runUrl?: string;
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
  cpuThrottle?: {
    requestedRate?: number;
    preEffectiveSlowdown: number | null;
    postEffectiveSlowdown: number | null;
    cpuThrottleVerified?: boolean;
  };
}

export interface LcpSideDiagnosticsInput {
  ttfbMs: number | null;
  resourceLoadDelayMs: number | null;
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
    requiredPairs: number;
    validPassCount: number;
    totalAttempts: number;
    cpuThrottleRetryCount: number;
    insufficientValidPasses: boolean;
  };
  head: {
    flowName: string;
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
      verified: boolean;
      source: string;
      origin: "builtin" | "custom";
      path: string | null;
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
  if (lossRegime === "resilience") {
    return "No verdict (resilience)";
  }
  if (overallVerdict === "INCONCLUSIVE") {
    if (metric.tier === "informational") return "INFORMATIONAL";
    return "INCONCLUSIVE";
  }
  if (
    metric.finalVerdict === "UNCONFIRMED (within noise)" ||
    metric.finalVerdict === "UNCONFIRMED (noise)"
  ) {
    return "Not distinguishable from noise";
  }
  if (metric.finalVerdict === "NO_VERDICT") {
    return "No verdict";
  }
  return metric.finalVerdict;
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

function buildHeadline(compare: CompareResultInput): {
  heading: string;
  subline: string | null;
} {
  const ov = compare.overallVerdict;
  if (compare.lossRegime === "resilience" || ov === "RESILIENCE_ONLY") {
    return {
      heading: "## VitalTest: Resilience profile (no verdicts)",
      subline:
        "Packet loss exceeds the verdict-capable threshold (>1%). Min, median, and max are shown per side without regression verdicts.",
    };
  }
  if (ov === "INCONCLUSIVE") {
    const validTotal = compare.base.validPassCount + compare.head.validPassCount;
    const reqTotal = compare.base.requiredPairs + compare.head.requiredPairs;
    return {
      heading: `## VitalTest: Inconclusive: only ${validTotal} of ${reqTotal} passes were valid`,
      subline:
        compare.inconclusiveReason ??
        `base ${compare.base.validPassCount}/${compare.base.requiredPairs}, head ${compare.head.validPassCount}/${compare.head.requiredPairs} valid passes.`,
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

function buildRunContextLine(compare: CompareResultInput): string | null {
  const ctx = compare.context;
  const parts: string[] = [];

  if (ctx?.baseUrl || ctx?.baseRef) {
    const bits: string[] = [];
    if (ctx.baseUrl) bits.push(`\`${escapeCell(redactUrlQuery(ctx.baseUrl))}\``);
    if (ctx.baseRef) bits.push(`(\`${escapeCell(ctx.baseRef)}\`)`);
    parts.push(`base ${bits.join(" ")}`);
  }
  if (ctx?.headUrl || ctx?.headRef) {
    const bits: string[] = [];
    if (ctx.headUrl) bits.push(`\`${escapeCell(redactUrlQuery(ctx.headUrl))}\``);
    if (ctx.headRef) bits.push(`(\`${escapeCell(ctx.headRef)}\`)`);
    parts.push(`head ${bits.join(" ")}`);
  }
  if (ctx?.flowName) {
    const safeFlowName = ctx.flowName.startsWith("url:")
      ? `url:${redactUrlQuery(ctx.flowName.slice(4))}`
      : ctx.flowName;
    parts.push(`flow \`${escapeCell(safeFlowName)}\``);
  }
  parts.push(`preset \`${escapeCell(compare.environment.preset.name)}\``);
  if (ctx?.runUrl) {
    const safeRunUrl = redactUrlQuery(ctx.runUrl);
    parts.push(`[workflow run](${safeRunUrl})`);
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
    const pStr =
      m.pValue === undefined || m.pValue === null ? "n/a" : m.pValue.toFixed(4);
    lines.push(
      `| ${escapeCell(humanMetricName(m.metric))} | ${fmtNum(m.baseMedian, m.unit)} | ${fmtNum(m.headMedian, m.unit)} | ${fmtDeltaAbs(m.deltaAbs, m.unit)} | ${fmtDeltaPct(m.deltaPct)} | ${escapeCell(displayVerdict(m, compare.overallVerdict, compare.lossRegime))} | ${escapeCell(fmtFlagRule(m))} | ${pStr} | ${fmtRange(m.baseSpread, m.unit, false)} | ${fmtRange(m.headSpread, m.unit, false)} |`
    );
  }
  return lines.join("\n");
}

function buildResourceDiffDetails(compare: CompareResultInput): string {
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
      lines.push(
        `| \`${escapeCell(r.key)}\` | ${escapeCell(r.resourceType)} | ${r.label} | ${r.baseMedianKb.toFixed(1)} KB | ${r.headMedianKb.toFixed(1)} KB | ${sign}${r.deltaKb.toFixed(1)} KB |`
      );
    }
  }
  lines.push("");
  lines.push(
    `_Grouped by ${escapeCell(diff.keyRule)}. Per-side median across valid passes (base=${diff.baseValidPasses}, head=${diff.headValidPasses}); missing entries count as 0. Entries without sizes and non-network schemes (blob:, data:, etc.) are ignored. Showing up to ${diff.maxRows} rows with |Δ| >= ${diff.thresholdKb} KB._`
  );
  lines.push("");
  lines.push("</details>");
  return lines.join("\n");
}

function buildInformationalDetails(compare: CompareResultInput): string {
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
      "| Side | TTFB | Resource load delay | Resource load duration | Element render delay | Distinct elements | Changed passes |"
    );
    parts.push("|---|---:|---:|---:|---:|---:|---:|");
    parts.push(
      `| base | ${fmtNum(b.ttfbMs, "ms")} | ${fmtNum(b.resourceLoadDelayMs, "ms")} | ${fmtNum(b.resourceLoadDurationMs, "ms")} | ${fmtNum(b.elementRenderDelayMs, "ms")} | ${b.distinctElements} | ${b.changedPasses} |`
    );
    parts.push(
      `| head | ${fmtNum(h.ttfbMs, "ms")} | ${fmtNum(h.resourceLoadDelayMs, "ms")} | ${fmtNum(h.resourceLoadDurationMs, "ms")} | ${fmtNum(h.elementRenderDelayMs, "ms")} | ${h.distinctElements} | ${h.changedPasses} |`
    );
    if (b.identities.length > 0 || h.identities.length > 0) {
      parts.push("");
      parts.push(
        `- Base LCP element(s): ${b.identities.map((id) => `\`${escapeCell(id)}\``).join(", ") || "n/a"}`
      );
      parts.push(
        `- Head LCP element(s): ${h.identities.map((id) => `\`${escapeCell(id)}\``).join(", ") || "n/a"}`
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
  lines.push("</details>");
  return lines.join("\n");
}

function buildEnvironmentLine(compare: CompareResultInput): string {
  const env = compare.environment;
  const shapingLabel =
    env.shapingMethod === "netem"
      ? "`netem`"
      : `\`${env.shapingMethod}\` (**not kernel netem** — fallback or unshaped; jitter/loss may not apply)`;
  const baseEff = medianEffectiveCpuSlowdown(compare.passes, "base");
  const headEff = medianEffectiveCpuSlowdown(compare.passes, "head");
  const replaced =
    compare.base.cpuThrottleRetryCount + compare.head.cpuThrottleRetryCount;
  const fallbackNote = env.shapingFallbackReason
    ? ` Fallback reason: ${escapeCell(env.shapingFallbackReason)}.`
    : "";
  const cpuDisplay = formatCpuModel(env.host.cpuModel);

  return `**Environment:** shaping=${shapingLabel} · effective CPU slowdown median: base \`${baseEff}\`, head \`${headEff}\` · invalid passes replaced: \`${replaced}\` (base ${compare.base.cpuThrottleRetryCount}, head ${compare.head.cpuThrottleRetryCount}) · CPU: \`${escapeCell(cpuDisplay)}\` · preset: \`${escapeCell(env.preset.name)}\`.${fallbackNote}`;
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
  if (trimmedSource.length > 0) {
    presetMeta.push(`source: ${escapeCell(trimmedSource)}`);
  }
  const presetParts: string[] = [
    `preset \`${escapeCell(preset.name)}\` (${presetMeta.join(", ")})`,
  ];
  if (limits) {
    presetParts.push(
      `limits: \`${limits.memoryMb ?? "none"} MB\` RAM, \`${limits.cpus ?? "none"}\` CPUs`
    );
  }
  if (probe) {
    presetParts.push(
      `target: \`${probe.expectedDownloadKbps} kbps\` down, \`${probe.expectedRttMs} ms\` RTT`
    );
  }
  lines.push(`**Assumptions & limits:** ${presetParts.join(" · ")}.`);
  if (!preset.verified) {
    lines.push(
      "The network numbers in this preset are assumptions or placeholders, not values measured from public data."
    );
  }
  if (trimmedSource.startsWith("TRAI")) {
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

export function renderComment(compare: CompareResultInput): string {
  const { heading, subline } = buildHeadline(compare);
  const runContext = buildRunContextLine(compare);
  const headlineBlock = [heading, runContext, subline]
    .filter((s): s is string => Boolean(s))
    .join("\n\n");
  const verdictTable = buildVerdictTable(compare);
  const envLine = buildEnvironmentLine(compare);
  let resourceDiffBlock = buildResourceDiffDetails(compare);
  let infoDetails = buildInformationalDetails(compare);
  let howToRead = buildHowToReadDetails(compare);
  const footer = buildAssumptionsFooter(compare);

  let warningsBlock = "";
  if (compare.warnings.length > 0) {
    warningsBlock = [
      "<details>",
      `<summary>Warnings (${compare.warnings.length})</summary>`,
      "",
      ...compare.warnings.map((w) => `- ${escapeCell(w)}`),
      "",
      "</details>",
    ].join("\n");
  }

  let output = assemble([
    REPORT_MARKER,
    headlineBlock,
    verdictTable,
    resourceDiffBlock,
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
