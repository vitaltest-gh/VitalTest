import { Command } from "commander";
import { CompareCliOptionsSchema, RunCliOptionsSchema } from "./cliOptions.js";
import { compareVitaltest, resolveTargetToFlow } from "./compare.js";
import { loadFlow, urlToFlow } from "./flow/schema.js";
import { parseHeadersFromEnv, redactSecretsText } from "./redact.js";
import { runVitaltest } from "./run.js";
import { shouldExitNonZero } from "./shaping/cpuVerify.js";

function getEnvHeaderSecrets(): string[] {
  try {
    return Object.values(parseHeadersFromEnv(process.env));
  } catch {
    return [];
  }
}

const program = new Command();

program
  .name("vitaltest")
  .description("Pre-merge web performance runner for Indian networks and budget Android devices")
  .version("0.1.0");

program
  .command("run")
  .description("Run a flow or URL under a preset's network and CPU constraints")
  .option("--flow <file>", "Path to a flow JSON file")
  .option("--url <url>", "URL to measure (shorthand for a one-step goto flow)")
  .option("--preset <name>", "Preset name from @vitaltest/presets")
  .option("--preset-file <path>", "Path to a custom preset JSON file (mutually exclusive with --preset)")
  .option("--passes <number>", "Number of cold-cache passes", "3")
  .option("--warmup <number>", "Number of discarded warmup passes before measured passes", "1")
  .option("--out <dir>", "Output directory for results.json and HAR files", "./out")
  .option("--shaping <mode>", "Shaping mode: auto | netem | cdp | none", "auto")
  .option("--allow-host-shaping", "Allow tc netem outside a container (dangerous: can cut off SSH/network)")
  .action(async (rawOptions: Record<string, unknown>) => {
    const parsed = RunCliOptionsSchema.safeParse(rawOptions);
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "options"}: ${issue.message}`)
        .join("\n");
      console.error(`Invalid CLI options:\n${details}`);
      process.exitCode = 1;
      return;
    }

    const opts = parsed.data;
    try {
      const flow = opts.flow ? loadFlow(opts.flow) : urlToFlow(opts.url!);
      const runStartMs = Date.now();
      const results = await runVitaltest({
        flow,
        presetName: opts.preset,
        presetFile: opts.presetFile,
        passes: opts.passes,
        warmupPasses: opts.warmup,
        outDir: opts.out,
        shaping: opts.shaping,
        allowHostShaping: opts.allowHostShaping ?? false,
      });
      const wallTimeSec = ((Date.now() - runStartMs) / 1000).toFixed(1);

      const fmt = (val: number | null, unit: string) =>
        val === null ? "null" : `${val.toFixed(1)} ${unit}`;
      const fmtRatio = (val: number | null) =>
        val === null ? "null" : `${val.toFixed(1)}x`;

      console.log(`VitalTest completed (${results.validPassCount}/${results.passCount} valid, ${results.passes.length} total attempt(s), ${results.cpuThrottleRetryCount} retry(ies), ${results.warmupPasses} warmup, ${wallTimeSec}s wall) -> ${opts.out}/results.json`);
      const presetOrigin =
        results.environment.preset.origin === "custom"
          ? `custom: ${results.environment.preset.path}`
          : "builtin";
      console.log(`  Preset:      ${results.environment.preset.name} (${presetOrigin}, verified: ${results.environment.preset.verified})`);
      console.log(`  Shaping:     ${results.environment.shapingMethod}`);
      if (results.environment.shapingFallbackReason) {
        console.log(`  Fallback:    ${results.environment.shapingFallbackReason}`);
      }
      if (results.environment.shapingProbe) {
        const p = results.environment.shapingProbe;
        console.log(
          `  Probe RTT:   baseline=${fmt(p.baselineRttMs, "ms")}, shaped=${fmt(p.shapedRttMs, "ms")}, expected=${fmt(p.expectedRttMs, "ms")}`
        );
        console.log(
          `  Probe DL:    achieved=${fmt(p.achievedDownloadKbps, "kbps")}, expected=${fmt(p.expectedDownloadKbps, "kbps")}`
        );
      }
      for (const p of results.passes) {
        const ct = p.cpuThrottle;
        const recon = p.transferReconciliation;
        const reconStr = recon
          ? `${recon.status} cdp=${recon.cdpKb.toFixed(2)}KB har=${recon.harKb === null ? "null" : recon.harKb.toFixed(2) + "KB"} skipped=${JSON.stringify(recon.skipped)} unmeasured=${recon.unmeasuredCount}`
          : "n/a";
        console.log(
          `  Attempt ${p.attempt}:  valid=${p.valid}, base=${fmt(ct.baselineMs, "ms")}, req=${ct.requestedRate}x, pre=${fmtRatio(ct.preEffectiveSlowdown)}, post=${fmtRatio(ct.postEffectiveSlowdown)}, verified=${ct.cpuThrottleVerified}, settle=${p.settleReason ?? "n/a"} (${p.settleMs ?? "n/a"} ms), ignored=${JSON.stringify(p.ignoredInFlight ?? {})}, lcp=${fmt(p.lcpMs, "ms")}, fcp=${fmt(p.fcpMs, "ms")}, recon=[${reconStr}]`
        );
      }
      console.log(`  LCP median:  ${fmt(results.metrics.lcpMs.median, "ms")}`);
      console.log(`  TBT median:  ${fmt(results.metrics.tbtMs.median, "ms")}`);
      console.log(`  Heap peak:   ${fmt(results.metrics.jsHeapPeakMb.median, "MB")}`);
      console.log(`  Transferred: ${fmt(results.metrics.totalTransferredKb.median, "KB")}`);
      for (const [label, metric] of Object.entries(results.metrics.clickToPaintMs)) {
        console.log(`  Click[${label}]: ${fmt(metric.median, "ms")}`);
      }
      if (results.warnings.length > 0) {
        console.log(`  Warnings (${results.warnings.length}):`);
        for (const warning of results.warnings) {
          console.log(`    - ${warning}`);
        }
      }

      const crashedPasses = results.passes.filter((p) => p.oomSuspected || p.error !== null);
      if (
        shouldExitNonZero({
          insufficientValidPasses: results.insufficientValidPasses,
          validPassCount: results.validPassCount,
          passCount: results.passCount,
          crashedPassCount: crashedPasses.length,
        })
      ) {
        console.error(
          `Error: run incomplete (valid=${results.validPassCount}/${results.passCount}, insufficientValidPasses=${results.insufficientValidPasses}, crashed=${crashedPasses.length}, oomSuspected=${crashedPasses.some((p) => p.oomSuspected)}).`
        );
        process.exitCode = 1;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Error: ${redactSecretsText(message, getEnvHeaderSecrets())}`);
      process.exitCode = 1;
    }
  });

program
  .command("compare")
  .description("Compare base and head (URL or flow JSON) in ABBA order in the same job")
  .requiredOption("--base <urlOrFlow>", "Base URL or path to base flow JSON file")
  .requiredOption("--head <urlOrFlow>", "Head URL or path to head flow JSON file")
  .option("--preset <name>", "Preset name from @vitaltest/presets")
  .option("--preset-file <path>", "Path to a custom preset JSON file (mutually exclusive with --preset)")
  .option("--pairs <number>", "Initial number of ABBA pairs (one pass per side per pair)", "3")
  .option("--max-parallel <number>", "Politeness guard: max concurrent passes (only 1 is permitted)", "1")
  .option("--out <dir>", "Output directory for compare.json, compare.md, and HAR files", "./out")
  .option("--shaping <mode>", "Shaping mode: auto | netem | cdp | none", "auto")
  .option("--allow-host-shaping", "Allow tc netem outside a container (dangerous: can cut off SSH/network)")
  .option("--base-ref <ref>", "Optional base git commit SHA or ref to record in compare.json")
  .option("--head-ref <ref>", "Optional head git commit SHA or ref to record in compare.json")
  .option("--run-url <url>", "Optional CI workflow run URL to record in compare.json")
  .option("--block-pattern <glob>", "URL glob pattern to block on both sides (repeatable)", (val: string, prev: string[] = []) => [...prev, val], [])
  .option("--no-block-defaults", "Disable built-in preview-platform request blocking patterns")
  .action(async (rawOptions: Record<string, unknown>) => {
    const parsed = CompareCliOptionsSchema.safeParse(rawOptions);
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "options"}: ${issue.message}`)
        .join("\n");
      console.error(`Invalid CLI options:\n${details}`);
      process.exitCode = 1;
      return;
    }

    const opts = parsed.data;
    try {
      const baseFlow = resolveTargetToFlow(opts.base);
      const headFlow = resolveTargetToFlow(opts.head);
      const startMs = Date.now();
      const result = await compareVitaltest({
        baseFlow,
        headFlow,
        presetName: opts.preset,
        presetFile: opts.presetFile,
        pairs: opts.pairs,
        maxParallel: opts.maxParallel ?? 1,
        outDir: opts.out,
        shaping: opts.shaping,
        allowHostShaping: opts.allowHostShaping ?? false,
        baseRef: opts.baseRef,
        headRef: opts.headRef,
        runUrl: opts.runUrl,
        blockPatterns: opts.blockPattern,
        blockDefaults: opts.blockDefaults ?? true,
      });
      const wallTimeSec = ((Date.now() - startMs) / 1000).toFixed(1);

      console.log(
        `VitalTest compare completed (${wallTimeSec}s wall) -> ${opts.out}/compare.json, ${opts.out}/compare.md`
      );
      console.log(`  Overall:     ${result.overallVerdict}`);
      console.log(
        `  Preset:      ${result.environment.preset.name} (${result.environment.preset.origin}, lossRegime=${result.lossRegime}, shaping=${result.environment.shapingMethod})`
      );
      console.log(
        `  Base:        ${result.base.validPassCount}/${result.base.requiredPairs} valid (${result.base.totalAttempts} attempts, ${result.base.cpuThrottleRetryCount} retries)`
      );
      console.log(
        `  Head:        ${result.head.validPassCount}/${result.head.requiredPairs} valid (${result.head.totalAttempts} attempts, ${result.head.cpuThrottleRetryCount} retries)`
      );
      console.log(
        `  Confirm:     triggered=${result.confirmOnFlagTriggered}, extraPairsRun=${result.confirmExtraPairsRun}`
      );
      for (const m of result.metrics) {
        const b = m.baseMedian === null ? "null" : `${m.baseMedian.toFixed(1)} ${m.unit}`;
        const h = m.headMedian === null ? "null" : `${m.headMedian.toFixed(1)} ${m.unit}`;
        const dPct =
          m.deltaPct === null
            ? "n/a"
            : `${m.deltaPct >= 0 ? "+" : ""}${m.deltaPct.toFixed(1)}%`;
        console.log(
          `  ${m.metric}: ${b} -> ${h} (${dPct}) [1st=${m.firstRoundVerdict}, final=${m.finalVerdict}]`
        );
      }
      if (result.warnings.length > 0) {
        console.log(`  Warnings (${result.warnings.length}):`);
        for (const w of result.warnings) {
          console.log(`    - ${w}`);
        }
      }

      if (result.overallVerdict === "INCONCLUSIVE") {
        console.error(
          `Error: comparison INCONCLUSIVE (${result.inconclusiveReason ?? "unknown reason"}).`
        );
        process.exitCode = 1;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Error: ${redactSecretsText(message, getEnvHeaderSecrets())}`);
      process.exitCode = 1;
    }
  });

await program.parseAsync(process.argv);
