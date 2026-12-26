import { existsSync, readFileSync } from "node:fs";

// Minimal structural type matching results.schema.ts so this formatter stays a
// pure function of results.json (reusable for PR comments in Phase 2).
export interface ResultsSummaryInput {
  passCount: number;
  validPassCount: number;
  cpuThrottleRetryCount: number;
  insufficientValidPasses: boolean;
  metrics: {
    lcpMs: { median: number | null };
    tbtMs: { median: number | null };
  };
  passes: Array<{
    attempt: number;
    valid: boolean;
    invalidReason: string | null;
    cpuThrottle: {
      requestedRate: number;
      baselineMs: number | null;
      preEffectiveSlowdown: number | null;
      postEffectiveSlowdown: number | null;
      cpuThrottleVerified: boolean;
    };
  }>;
  environment: {
    shapingMethod: string;
    shapingProbe: {
      shapedRttMs: number | null;
      expectedRttMs: number;
      achievedDownloadKbps: number | null;
      expectedDownloadKbps: number;
    } | null;
  };
  warnings: string[];
}

export function fmtNum(value: number | null, suffix: string): string {
  return value === null ? "n/a" : `${value.toFixed(1)}${suffix}`;
}

export function fmtMedian(value: number | null, suppressed: boolean): string {
  if (suppressed) return "suppressed";
  return value === null ? "null" : `${value.toFixed(1)} ms`;
}

export function escapeCell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

/**
 * Pure function rendering a single VitalTest results.json into markdown
 * (suitable for $GITHUB_STEP_SUMMARY now and PR comments later).
 */
export function formatResultsMarkdown(
  results: ResultsSummaryInput,
  label: string
): string {
  const probe = results.environment.shapingProbe;
  const rttCell = probe
    ? `${fmtNum(probe.shapedRttMs, " ms")} / ${probe.expectedRttMs} ms`
    : "n/a";
  const dlCell = probe
    ? `${fmtNum(probe.achievedDownloadKbps, " kbps")} / ${probe.expectedDownloadKbps} kbps`
    : "n/a";

  const lines: string[] = [];
  lines.push(`### ${label}`);
  lines.push("");
  lines.push(
    "| Shaping | Valid / Req | Total attempts | Retries | Shaped RTT / Expected | Achieved DL / Expected | LCP median | TBT median |"
  );
  lines.push("|---|---|---|---|---|---|---|---|");
  lines.push(
    `| \`${results.environment.shapingMethod}\` | ${results.validPassCount}/${results.passCount} | ${results.passes.length} | ${results.cpuThrottleRetryCount} | ${rttCell} | ${dlCell} | ${fmtMedian(results.metrics.lcpMs.median, results.insufficientValidPasses)} | ${fmtMedian(results.metrics.tbtMs.median, results.insufficientValidPasses)} |`
  );
  lines.push("");
  lines.push("| Attempt | Valid | Base (ms) | Pre eff | Post eff | Invalid reason |");
  lines.push("|---:|---|---:|---:|---:|---|");
  for (const p of results.passes) {
    const ct = p.cpuThrottle;
    lines.push(
      `| ${p.attempt} | ${p.valid ? "true" : "false"} | ${ct.baselineMs === null ? "n/a" : ct.baselineMs.toFixed(1)} | ${fmtNum(ct.preEffectiveSlowdown, "x")} | ${fmtNum(ct.postEffectiveSlowdown, "x")} | ${p.invalidReason ? escapeCell(p.invalidReason) : "-"} |`
    );
  }
  if (results.warnings.length > 0) {
    lines.push("");
    lines.push("**Warnings:**");
    for (const w of results.warnings) {
      lines.push(`- ${w}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

export function summarizeResultsEntries(
  entries: ReadonlyArray<{ label: string; path: string }>
): string {
  const sections: string[] = [];
  for (const entry of entries) {
    if (!existsSync(entry.path)) {
      sections.push(`### ${entry.label}\n\n_Skipped or missing: \`${entry.path}\`_\n`);
      continue;
    }
    const parsed = JSON.parse(readFileSync(entry.path, "utf8")) as ResultsSummaryInput;
    sections.push(formatResultsMarkdown(parsed, entry.label));
  }
  return sections.join("\n");
}
