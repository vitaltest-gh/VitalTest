import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Controlled experiment for Step 1.3b: why CDP Emulation.setCPUThrottlingRate
// intermittently drops to ~1x across fresh Chromium contexts.
//
// Usage:
//   packages/runner/node_modules/.bin/tsx scripts/cpu-throttle-experiment.ts [options]
//
// Options:
//   --trials <n>          Trials per condition (default: 20)
//   --rate <n>            Requested CPU throttling rate (default: 4)
//   --condition <list>    Comma-separated condition IDs (default: c1,c2,c3,c4,c5)
//   --url <url>           Target ?cpu=work URL (default: starts local fixture server)
//   --label <name>        Environment label for output (default: host)
//   --out <path>          Write raw JSON report to this path
//   --channel <name>      Optional Playwright browser channel (e.g. chromium)

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const PLAYWRIGHT_ENTRY = pathToFileURL(
  resolve(REPO_ROOT, "packages/runner/node_modules/playwright/index.mjs")
).href;
const FIXTURE_SERVER_ENTRY = pathToFileURL(
  resolve(REPO_ROOT, "fixtures/site/server.mjs")
).href;

// Tolerance band around requested rate: [0.7 * rate, 1.4 * rate]
// (at rate 4 -> [2.8x, 5.6x]).
const BAND_LOW_RATIO = 0.7;
const BAND_HIGH_RATIO = 1.4;
const PROBE_ITERATIONS = 5_500_000;
const POST_LOAD_IDLE_MS = 500;

type ConditionId = "c1" | "c2" | "c3" | "c4" | "c5";

interface TrialRecord {
  trial: number;
  unthrottledMs: number;
  throttledMs: number;
  effectiveSlowdown: number;
  inBand: boolean;
  postProbeUnthrottledMs?: number;
  postProbeThrottledMs?: number;
  postEffectiveSlowdown?: number;
  postInBand?: boolean;
}

interface ConditionSummary {
  id: ConditionId;
  description: string;
  launchArgs: string[];
  trials: number;
  requestedRate: number;
  bandLow: number;
  bandHigh: number;
  unthrottledMedianMs: number;
  unthrottledMinMs: number;
  unthrottledMaxMs: number;
  inBandCount: number;
  near1xCount: number;
  highCount: number;
  effectiveMin: number;
  effectiveMedian: number;
  effectiveMax: number;
  postInBandCount?: number;
  postEffectiveMin?: number;
  postEffectiveMedian?: number;
  postEffectiveMax?: number;
  rawTrials: TrialRecord[];
}

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function minOf(values: number[]): number {
  return Math.min(...values);
}

function maxOf(values: number[]): number {
  return Math.max(...values);
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function getUptime(): string {
  try {
    return execFileSync("uptime", { encoding: "utf8" }).trim();
  } catch {
    return "unavailable";
  }
}

const CONDITIONS: Record<
  ConditionId,
  { description: string; launchArgs: string[] }
> = {
  c1: {
    description: "Current behavior: apply throttle after newPage(), then goto",
    launchArgs: [],
  },
  c2: {
    description: "goto('about:blank'), apply throttle, then goto(target)",
    launchArgs: [],
  },
  c3: {
    description: "Apply throttle + re-apply on every main-frame framenavigated and load",
    launchArgs: [],
  },
  c4: {
    description: "Same as c3 + 500ms idle wait after load (measures both FCP-work and post-wait probe)",
    launchArgs: [],
  },
  c5: {
    description: "Disable site isolation (--disable-site-isolation-trials --disable-features=IsolateOrigins,site-per-process) + c3",
    launchArgs: [
      "--disable-site-isolation-trials",
      "--disable-features=IsolateOrigins,site-per-process",
    ],
  },
};

async function runSingleTrial(params: {
  browser: any;
  targetUrl: string;
  condition: ConditionId;
  rate: number;
  applyThrottle: boolean;
}): Promise<{ workMs: number; postProbeMs?: number }> {
  const { browser, targetUrl, condition, rate, applyThrottle } = params;
  const context = await browser.newContext();
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);

  let navHandler: ((frame: any) => void) | null = null;
  let pendingReapply: Promise<unknown>[] = [];

  const sendRate = () => {
    if (!applyThrottle) return Promise.resolve();
    return cdp.send("Emulation.setCPUThrottlingRate", { rate });
  };

  try {
    if (condition === "c1") {
      await sendRate();
      await page.goto(targetUrl, { waitUntil: "load" });
    } else if (condition === "c2") {
      await page.goto("about:blank");
      await sendRate();
      await page.goto(targetUrl, { waitUntil: "load" });
    } else {
      // c3, c4, c5: apply before goto and re-apply on main-frame navigation + after load.
      await sendRate();
      if (applyThrottle) {
        navHandler = (frame: any) => {
          if (frame === page.mainFrame()) {
            pendingReapply.push(sendRate().catch(() => undefined));
          }
        };
        page.on("framenavigated", navHandler);
      }
      await page.goto(targetUrl, { waitUntil: "load" });
      await Promise.all(pendingReapply);
      pendingReapply = [];
      await sendRate();
    }

    await page.waitForFunction(
      () =>
        typeof (window as unknown as { __vitaltestWorkDurationMs?: unknown })
          .__vitaltestWorkDurationMs === "number",
      undefined,
      { timeout: 30_000 }
    );
    const workMs: number = await page.evaluate(
      () =>
        (window as unknown as { __vitaltestWorkDurationMs: number })
          .__vitaltestWorkDurationMs
    );

    let postProbeMs: number | undefined;
    if (condition === "c4") {
      await page.waitForTimeout(POST_LOAD_IDLE_MS);
      postProbeMs = await page.evaluate((iters: number) => {
        const start = performance.now();
        let acc = 0;
        for (let i = 0; i < iters; i += 1) {
          acc = (acc + Math.sqrt(acc + i + 1)) % 100000;
        }
        (window as unknown as { __probeAcc?: number }).__probeAcc = acc;
        return performance.now() - start;
      }, PROBE_ITERATIONS);
    }

    return { workMs, postProbeMs };
  } finally {
    if (navHandler) {
      page.off("framenavigated", navHandler);
    }
    try {
      await cdp.detach();
    } catch {
      // ignore
    }
    await context.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const trials = Number.parseInt(getArg(args, "--trials") ?? "20", 10);
  const rate = Number.parseFloat(getArg(args, "--rate") ?? "4");
  const label = getArg(args, "--label") ?? "host";
  const outPath = getArg(args, "--out");
  const channel = getArg(args, "--channel");
  const condRaw = getArg(args, "--condition") ?? "c1,c2,c3,c4,c5";
  const condIds = condRaw.split(",").map((s) => s.trim()) as ConditionId[];
  for (const id of condIds) {
    if (!CONDITIONS[id]) {
      throw new Error(`Unknown condition "${id}". Valid: c1,c2,c3,c4,c5`);
    }
  }

  const startUptime = getUptime();
  const pw = await import(PLAYWRIGHT_ENTRY);
  const chromium = pw.chromium;

  let targetUrl = getArg(args, "--url") ?? "";
  let closeServer: (() => Promise<void>) | null = null;
  if (!targetUrl) {
    const mod = await import(FIXTURE_SERVER_ENTRY);
    const server = mod.createFixtureServer({ delayMs: 50 });
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
    const addr = server.address() as AddressInfo;
    targetUrl = `http://127.0.0.1:${addr.port}/?cpu=work`;
    closeServer = () =>
      new Promise<void>((res, rej) =>
        server.close((err?: Error) => (err ? rej(err) : res()))
      );
  }

  const bandLow = round2(rate * BAND_LOW_RATIO);
  const bandHigh = round2(rate * BAND_HIGH_RATIO);
  const summaries: ConditionSummary[] = [];
  let chromiumVersion = "unknown";

  try {
    for (const id of condIds) {
      const spec = CONDITIONS[id];
      const launchOpts: Record<string, unknown> = {
        headless: true,
        args: spec.launchArgs,
      };
      if (channel) {
        launchOpts.channel = channel;
      }
      const browser = await chromium.launch(launchOpts);
      chromiumVersion = browser.version();

      try {
        // Warmup (discarded) so browser/GPU/V8 cold start doesn't skew trial 1.
        await runSingleTrial({
          browser,
          targetUrl,
          condition: id,
          rate,
          applyThrottle: false,
        });

        const rawPairs: Array<{
          trial: number;
          u: { workMs: number; postProbeMs?: number };
          t: { workMs: number; postProbeMs?: number };
        }> = [];

        for (let trial = 1; trial <= trials; trial += 1) {
          const u = await runSingleTrial({
            browser,
            targetUrl,
            condition: id,
            rate,
            applyThrottle: false,
          });
          const t = await runSingleTrial({
            browser,
            targetUrl,
            condition: id,
            rate,
            applyThrottle: true,
          });
          rawPairs.push({ trial, u, t });
        }

        const uValues = rawPairs.map((p) => p.u.workMs);
        const uMed = median(uValues);
        const uPostValues =
          id === "c4" ? rawPairs.map((p) => p.u.postProbeMs!) : [];
        const uPostMed = id === "c4" ? median(uPostValues) : 0;

        const rawTrials: TrialRecord[] = rawPairs.map(({ trial, u, t }) => {
          const eff = t.workMs / uMed;
          const rec: TrialRecord = {
            trial,
            unthrottledMs: round2(u.workMs),
            throttledMs: round2(t.workMs),
            effectiveSlowdown: round2(eff),
            inBand: eff >= bandLow && eff <= bandHigh,
          };
          if (id === "c4" && t.postProbeMs !== undefined && u.postProbeMs !== undefined) {
            const pEff = t.postProbeMs / uPostMed;
            rec.postProbeUnthrottledMs = round2(u.postProbeMs);
            rec.postProbeThrottledMs = round2(t.postProbeMs);
            rec.postEffectiveSlowdown = round2(pEff);
            rec.postInBand = pEff >= bandLow && pEff <= bandHigh;
          }
          return rec;
        });

        const effs = rawTrials.map((r) => r.effectiveSlowdown);
        const summary: ConditionSummary = {
          id,
          description: spec.description,
          launchArgs: spec.launchArgs,
          trials,
          requestedRate: rate,
          bandLow,
          bandHigh,
          unthrottledMedianMs: round2(uMed),
          unthrottledMinMs: round2(minOf(uValues)),
          unthrottledMaxMs: round2(maxOf(uValues)),
          inBandCount: rawTrials.filter((r) => r.inBand).length,
          near1xCount: rawTrials.filter((r) => r.effectiveSlowdown < 1.5).length,
          highCount: rawTrials.filter((r) => r.effectiveSlowdown > bandHigh).length,
          effectiveMin: round2(minOf(effs)),
          effectiveMedian: round2(median(effs)),
          effectiveMax: round2(maxOf(effs)),
          rawTrials,
        };

        if (id === "c4") {
          const pEffs = rawTrials.map((r) => r.postEffectiveSlowdown!);
          summary.postInBandCount = rawTrials.filter((r) => r.postInBand).length;
          summary.postEffectiveMin = round2(minOf(pEffs));
          summary.postEffectiveMedian = round2(median(pEffs));
          summary.postEffectiveMax = round2(maxOf(pEffs));
        }

        summaries.push(summary);
      } finally {
        await browser.close();
      }
    }
  } finally {
    if (closeServer) {
      await closeServer();
    }
  }

  const report = {
    label,
    timestamp: new Date().toISOString(),
    uptimeStart: startUptime,
    node: process.version,
    chromium: chromiumVersion,
    channel: channel ?? "default(headless-shell)",
    targetUrl,
    requestedRate: rate,
    toleranceBand: `[${bandLow}x, ${bandHigh}x] (${BAND_LOW_RATIO}x..${BAND_HIGH_RATIO}x of ${rate})`,
    summaries,
  };

  console.log(`=== CPU Throttle Experiment (${label}) ===`);
  console.log(`uptime:   ${startUptime}`);
  console.log(`node:     ${process.version} | chromium: ${chromiumVersion} (${report.channel})`);
  console.log(`rate:     ${rate} | tolerance band: [${bandLow}x, ${bandHigh}x] | trials: ${trials}`);
  console.log("");
  console.log("cond | inBand | <1.5x | >high | unthrMed | effMin | effMed | effMax | per-trial effective");
  console.log("-----+--------+-------+-------+----------+--------+--------+--------+--------------------");
  for (const s of summaries) {
    console.log(
      `${s.id.padEnd(4)} | ${`${s.inBandCount}/${s.trials}`.padEnd(6)} | ${String(s.near1xCount).padEnd(5)} | ${String(s.highCount).padEnd(5)} | ${`${s.unthrottledMedianMs}ms`.padEnd(8)} | ${`${s.effectiveMin}x`.padEnd(6)} | ${`${s.effectiveMedian}x`.padEnd(6)} | ${`${s.effectiveMax}x`.padEnd(6)} | [${s.rawTrials.map((r) => r.effectiveSlowdown).join(", ")}]`
    );
    if (s.id === "c4") {
      console.log(
        `c4*  | ${`${s.postInBandCount}/${s.trials}`.padEnd(6)} | ${String(s.rawTrials.filter((r) => (r.postEffectiveSlowdown ?? 0) < 1.5).length).padEnd(5)} | ${String(s.rawTrials.filter((r) => (r.postEffectiveSlowdown ?? 0) > s.bandHigh).length).padEnd(5)} | (post+500)| ${`${s.postEffectiveMin}x`.padEnd(6)} | ${`${s.postEffectiveMedian}x`.padEnd(6)} | ${`${s.postEffectiveMax}x`.padEnd(6)} | [${s.rawTrials.map((r) => r.postEffectiveSlowdown).join(", ")}]`
      );
    }
  }

  if (outPath) {
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`\nWrote raw JSON -> ${outPath}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
