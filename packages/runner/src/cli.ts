import { Command } from "commander";
import { z } from "zod";
import { loadFlow, urlToFlow } from "./flow/schema.js";
import { runVitaltest } from "./run.js";

const RunCliOptionsSchema = z
  .strictObject({
    flow: z.string().min(1).optional(),
    url: z.string().min(1).optional(),
    preset: z.string().min(1),
    passes: z.coerce.number().int().min(1).max(100),
    warmup: z.coerce.number().int().min(0).max(20),
    out: z.string().min(1),
    shaping: z.enum(["auto", "netem", "cdp", "none"]),
  })
  .refine((opts) => Boolean(opts.flow) !== Boolean(opts.url), {
    message: "Provide exactly one of --flow <file.json> or --url <url>.",
  });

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
  .requiredOption("--preset <name>", "Preset name from @vitaltest/presets")
  .option("--passes <number>", "Number of cold-cache passes", "3")
  .option("--warmup <number>", "Number of discarded warmup passes before measured passes", "1")
  .option("--out <dir>", "Output directory for results.json and HAR files", "./out")
  .option("--shaping <mode>", "Shaping mode: auto | netem | cdp | none", "auto")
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
    if (opts.shaping === "netem") {
      console.error(
        'Error: --shaping netem is not implemented until Step 1.3 (Linux kernel shaping). Use "auto", "cdp", or "none".'
      );
      process.exitCode = 1;
      return;
    }

    try {
      const flow = opts.flow ? loadFlow(opts.flow) : urlToFlow(opts.url!);
      const results = await runVitaltest({
        flow,
        presetName: opts.preset,
        passes: opts.passes,
        warmupPasses: opts.warmup,
        outDir: opts.out,
        shaping: opts.shaping,
      });

      const fmt = (val: number | null, unit: string) =>
        val === null ? "null" : `${val.toFixed(1)} ${unit}`;

      console.log(`VitalTest completed (${results.passCount} pass(es), ${results.warmupPasses} warmup) -> ${opts.out}/results.json`);
      console.log(`  Preset:      ${results.environment.preset.name} (verified: ${results.environment.preset.verified})`);
      console.log(`  Shaping:     ${results.environment.shapingMethod}`);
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
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Error: ${message}`);
      process.exitCode = 1;
    }
  });

await program.parseAsync(process.argv);
