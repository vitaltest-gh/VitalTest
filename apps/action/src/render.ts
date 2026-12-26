/**
 * Pure PR comment renderer for VitalTest (`<!-- vitaltest-pr-report -->`).
 *
 * Product-honesty rules enforced here (and asserted in action.test.ts):
 * - First line is always the hidden idempotency marker.
 * - No pass/fail badge and no alarm colors or words like "FAILED" anywhere.
 * - UNCHANGED states that a change smaller than this page's noise allows cannot be detected.
 * - INCONCLUSIVE never displays UNCHANGED for any verdict metric.
 * - UNCONFIRMED uses neutral wording ("within this page's noise").
 * - Resilience loss regime (>1% packet loss) emits no verdicts; shows min/median/max per side.
 * - Non-netem shaping is flagged clearly.
 * - Assumptions footer states unverified preset values and what is NOT emulated.
 * - Size guard keeps the comment under 60,000 characters (GitHub limit: 65,536).
 */

export const REPORT_MARKER = "<!-- vitaltest-pr-report -->";
export const MAX_COMMENT_CHARS = 60_000;

export type MetricUnit = "ms" | "KB" | "MB" | "count";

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
  baseSpread: { min: number | null; median: number | null; max: number | null; values?: Array<number | null> };
  headSpread: { min: number | null; median: number | null; max: number | null; values?: Array<number | null> };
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
  passes: ComparePassInput[];
  warnings: string[];
}

function escapeCell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll(/\r?\n/g, " ");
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
  if (metric.finalVerdict === "UNCONFIRMED (within noise)") {
    return "Within this page's noise";
  }
  if (metric.finalVerdict === "UNCONFIRMED (noise)") {
    return "Unconfirmed (did not persist)";
  }
  if (metric.finalVerdict === "NO_VERDICT") {
    return "No verdict";
  }
  return metric.finalVerdict;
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
  if (ov === "REGRESSION") {
    const regs = compare.metrics
      .filter((m) => m.tier !== "informational" && m.finalVerdict === "REGRESSION")
      .map((m) => `\`${m.metric}\``);
    return {
      heading: `## VitalTest: Possible regression: ${regs.length > 0 ? regs.join(", ") : "see table"}`,
      subline: "Advisory only — this report does not block merging.",
    };
  }
  if (ov === "IMPROVEMENT") {
    const imps = compare.metrics
      .filter((m) => m.tier !== "informational" && m.finalVerdict === "IMPROVEMENT")
      .map((m) => `\`${m.metric}\``);
    return {
      heading: `## VitalTest: Improvement detected: ${imps.length > 0 ? imps.join(", ") : "see table"}`,
      subline: "Advisory only — measured in the same job in alternating ABBA order.",
    };
  }
  if (ov === "UNCONFIRMED (within noise)" || ov === "UNCONFIRMED (noise)") {
    return {
      heading: "## VitalTest: Shift was within this page's noise (unconfirmed)",
      subline:
        "One or more metrics crossed the initial threshold in round 1, but did not remain clearly separated from this page's own pass-to-pass variation.",
    };
  }
  return {
    heading: "## VitalTest: No significant change detected",
    subline:
      "A change smaller than what this page's noise allows cannot be detected.",
  };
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
        `| \`${escapeCell(m.metric)}\` | ${fmtRange(m.baseSpread, m.unit, true)} | ${fmtRange(m.headSpread, m.unit, true)} | No verdict (resilience) |`
      );
    }
    return lines.join("\n");
  }

  lines.push(
    "| Metric | Base median | Head median | Δ abs | Δ % | Verdict | p-value | Base min–max | Head min–max |"
  );
  lines.push("|---|---:|---:|---:|---:|---|---:|---|---|");
  for (const m of verdictMetrics) {
    const pStr =
      m.pValue === undefined || m.pValue === null ? "n/a" : m.pValue.toFixed(4);
    lines.push(
      `| \`${escapeCell(m.metric)}\` | ${fmtNum(m.baseMedian, m.unit)} | ${fmtNum(m.headMedian, m.unit)} | ${fmtDeltaAbs(m.deltaAbs, m.unit)} | ${fmtDeltaPct(m.deltaPct)} | ${escapeCell(displayVerdict(m, compare.overallVerdict, compare.lossRegime))} | ${pStr} | ${fmtRange(m.baseSpread, m.unit, false)} | ${fmtRange(m.headSpread, m.unit, false)} |`
    );
  }
  return lines.join("\n");
}

function buildInformationalDetails(compare: CompareResultInput): string {
  const infoMetrics = compare.metrics.filter((m) => m.tier === "informational");
  const parts: string[] = [];
  parts.push("<details>");
  parts.push("<summary>Informational metrics &amp; LCP diagnostics</summary>");
  parts.push("");

  if (infoMetrics.length > 0) {
    parts.push("| Metric | Base median | Head median | Δ abs | Δ % | Base min–max | Head min–max |");
    parts.push("|---|---:|---:|---:|---:|---|---|");
    for (const m of infoMetrics) {
      parts.push(
        `| \`${escapeCell(m.metric)}\` | ${fmtNum(m.baseMedian, m.unit)} | ${fmtNum(m.headMedian, m.unit)} | ${fmtDeltaAbs(m.deltaAbs, m.unit)} | ${fmtDeltaPct(m.deltaPct)} | ${fmtRange(m.baseSpread, m.unit, false)} | ${fmtRange(m.headSpread, m.unit, false)} |`
      );
    }
    parts.push("");
  }

  if (compare.lcpDiagnostics) {
    const b = compare.lcpDiagnostics.base;
    const h = compare.lcpDiagnostics.head;
    parts.push("**LCP breakdown (medians, informational only)**");
    parts.push("");
    parts.push("| Side | TTFB | Resource load delay | Resource load duration | Element render delay | Distinct elements | Changed passes |");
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
    : "No (round 1 only; no metric crossed the initial threshold).";
  const alphaStr =
    rp.separationAlpha !== undefined ? String(rp.separationAlpha) : "not recorded (legacy run)";

  const lines: string[] = [];
  lines.push("<details>");
  lines.push("<summary>How to read this</summary>");
  lines.push("");
  lines.push("- **Advisory only:** this report does not block merging in v1.");
  lines.push(
    `- **Design:** ${compare.base.requiredPairs} counted pass(es) per side (base/head), measured in alternating ABBA order inside the same job.`
  );
  lines.push(`- **Confirm round:** ${confirmText}`);
  lines.push(`- **Separation threshold (alpha):** \`${alphaStr}\` (Mann-Whitney U test on combined passes after confirm round).`);
  lines.push(
    `- **Low-loss boundary:** \`${rp.lowLossMaxPct}%\` packet loss (above this is resilience-only, no verdicts).`
  );
  lines.push("");
  lines.push("**Rule parameters from `compare.json`:**");
  for (const m of compare.metrics) {
    if (m.tier === "informational") continue;
    lines.push(
      `- \`${escapeCell(m.metric)}\`: relative > \`${Math.round(m.relativeThreshold * 100)}%\` and absolute > \`${m.floor} ${m.unit}\`${m.confirmRequired ? " (confirm required under low loss)" : ""}`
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

  return `**Environment:** shaping=${shapingLabel} · effective CPU slowdown median: base \`${baseEff}\`, head \`${headEff}\` · invalid passes replaced: \`${replaced}\` (base ${compare.base.cpuThrottleRetryCount}, head ${compare.head.cpuThrottleRetryCount}) · CPU: \`${escapeCell(env.host.cpuModel)}\` · preset: \`${escapeCell(env.preset.name)}\`.${fallbackNote}`;
}

function buildAssumptionsFooter(compare: CompareResultInput): string {
  const env = compare.environment;
  const preset = env.preset;
  const limits = env.appliedLimits;
  const probe = env.shapingProbe;
  const lines: string[] = [];

  lines.push("---");
  const presetParts: string[] = [
    `preset \`${escapeCell(preset.name)}\` (origin: \`${preset.origin}\`, verified: \`${preset.verified}\`, source: ${escapeCell(preset.source)})`,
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
      "This preset has `provenance.verified = false`: its network numbers (RTT, jitter, packet loss, and/or throughput) are **assumptions**, not verified measurements."
    );
  }
  lines.push(
    "Does **not** emulate real Android device thermal throttling or OEM memory killers; `cpuSlowdown` is a multiplier on the runner CPU, so CPU-bound timings vary with host speed. TBT and scripted click-to-paint are lab proxies for INP, not INP itself."
  );
  return lines.join("\n");
}

function assemble(sections: readonly string[]): string {
  return `${sections.filter((s) => s.length > 0).join("\n\n")}\n`;
}

export function renderComment(compare: CompareResultInput): string {
  const { heading, subline } = buildHeadline(compare);
  const headlineBlock = subline ? `${heading}\n\n${subline}` : heading;
  const verdictTable = buildVerdictTable(compare);
  const envLine = buildEnvironmentLine(compare);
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
      envLine,
      infoDetails,
      howToRead,
      warningsBlock,
      footer,
    ]);
  }

  if (output.length > MAX_COMMENT_CHARS) {
    howToRead = "_How-to-read details truncated to keep this comment under GitHub's 65,536-character limit._";
    output = assemble([
      REPORT_MARKER,
      headlineBlock,
      verdictTable,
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
