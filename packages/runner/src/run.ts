import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { loadPreset } from "@vitaltest/presets";
import {
  aggregateMetric,
  UNSTABLE_CV_THRESHOLD,
  UNSTABLE_MIN_SPREAD_KB,
  UNSTABLE_MIN_SPREAD_MB,
  UNSTABLE_MIN_SPREAD_MS,
} from "./aggregate.js";
import { runCpuBenchmark } from "./benchmark.js";
import {
  armClickMeasure,
  awaitClickMeasure,
  collectInPageMetrics,
  installInPageCollector,
} from "./collect/inPage.js";
import {
  checkTransferReconciliation,
  computeHarTransferredKb,
  HAR_RECONCILE_TOLERANCE_RATIO,
  HEAP_SAMPLE_INTERVAL_MS,
  startNodeMetricsCollector,
} from "./collect/nodeMetrics.js";
import { buildEnvironmentBlock } from "./env.js";
import type { Flow } from "./flow/schema.js";
import { ResultsSchema, type PassResult, type Results } from "./results.schema.js";
import { applyCdpShaping, type ShapingMethod } from "./shaping/cdp.js";

/** Network idle quiet window before finishing a pass (matches Playwright networkidle). */
export const NETWORK_IDLE_MS = 500;
/** Hard cap for waiting for page settle after flow steps finish. */
export const SETTLE_TIMEOUT_MS = 30_000;

export const METRIC_DEFINITIONS = {
  lcpMs:
    "Largest Contentful Paint via buffered PerformanceObserver (largest-contentful-paint), last entry before page settles.",
  tbtMs:
    "Sum of max(0, duration - 50ms) over longtask entries with startTime >= FCP. Lab approximation; differs slightly from Lighthouse's FCP-to-TTI window.",
  clickToPaintMs:
    "Time from click dispatch to the first double requestAnimationFrame after the first DOM mutation following the click. Records null and a warning if no mutation occurs within 5s. Scripted lab proxy for INP, not INP.",
  jsHeapPeakMb: `Max JSHeapUsedSize sampled via CDP Performance.getMetrics every ${HEAP_SAMPLE_INTERVAL_MS}ms. Peaks between samples can be missed.`,
  totalTransferredKb:
    `Sum of encodedDataLength from CDP Network.loadingFinished events (KB = bytes / 1024), reconciled against HAR response._transferSize (mode: "full") within ${(HAR_RECONCILE_TOLERANCE_RATIO * 100).toFixed(0)}% tolerance.`,
};

export interface RunOptions {
  flow: Flow;
  presetName: string;
  passes: number;
  warmupPasses?: number;
  outDir: string;
  shaping: "auto" | "cdp" | "none" | "netem";
}

export async function runVitaltest(options: RunOptions): Promise<Results> {
  if (options.shaping === "netem") {
    throw new Error(
      'Shaping mode "netem" is not implemented until Step 1.3 (Linux kernel shaping).'
    );
  }

  const effectiveShaping: "cdp" | "none" =
    options.shaping === "auto" ? "cdp" : options.shaping;

  const preset = loadPreset(options.presetName);
  const outDir = resolve(options.outDir);
  mkdirSync(outDir, { recursive: true });

  const warmupPasses = options.warmupPasses ?? 1;

  // Measure host CPU speed BEFORE browser throttling so results stay comparable across machines.
  const cpuBenchmark = runCpuBenchmark();

  // Keep the browser process warm across warmup and measured passes so Chromium
  // process/GPU/JIT startup overhead does not skew the first measured pass, while
  // creating a brand-new BrowserContext on every pass so HTTP cache, cookies, and
  // storage start completely cold.
  const browser = await chromium.launch({ headless: true });
  const chromiumVersion = browser.version();
  const passResults: PassResult[] = [];
  const clickLabels = new Set<string>();
  let recordedShapingMethod: ShapingMethod =
    effectiveShaping === "cdp" ? "cdp-emulation" : "none";
  let recordedNotApplied: string[] = [];

  const executeFlowSteps = async (
    page: Awaited<ReturnType<Awaited<ReturnType<typeof browser.newContext>>["newPage"]>>,
    recordClicks: boolean,
    clickToPaintMs: Record<string, number | null>,
    passWarnings: string[]
  ) => {
    for (const step of options.flow.steps) {
      if (step.type === "goto") {
        await page.goto(step.url, {
          waitUntil: "load",
          timeout: SETTLE_TIMEOUT_MS,
        });
      } else if (step.type === "fill") {
        await page.locator(step.selector).first().fill(step.value);
      } else if (step.type === "waitForSelector") {
        await page
          .locator(step.selector)
          .first()
          .waitFor({
            state: "visible",
            timeout: step.timeoutMs ?? SETTLE_TIMEOUT_MS,
          });
      } else if (step.type === "click") {
        if (recordClicks && step.measure) {
          clickLabels.add(step.measure);
          await armClickMeasure(page, step.measure);
          await page.locator(step.selector).first().click();
          const measured = await awaitClickMeasure(page, step.measure);
          clickToPaintMs[step.measure] = measured.durationMs;
          if (measured.warning) {
            passWarnings.push(measured.warning);
          }
        } else {
          await page.locator(step.selector).first().click();
        }
      }
    }
  };

  try {
    // Discarded warmup passes: warm browser process, fresh cold-cache context each pass.
    for (let warmupIndex = 1; warmupIndex <= warmupPasses; warmupIndex += 1) {
      const context = await browser.newContext();
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);

      const shapingInfo = await applyCdpShaping(cdp, preset, effectiveShaping);
      recordedShapingMethod = shapingInfo.shapingMethod;
      recordedNotApplied = shapingInfo.notApplied;

      await executeFlowSteps(page, false, {}, []);
      try {
        await page.waitForLoadState("networkidle", {
          timeout: SETTLE_TIMEOUT_MS,
        });
      } catch {
        // Warmup is discarded; settle timeouts are only reported on measured passes.
      }
      await cdp.detach();
      await context.close();
    }

    for (let passIndex = 1; passIndex <= options.passes; passIndex += 1) {
      const harFileName = `pass-${passIndex}.har`;
      const harPath = join(outDir, harFileName);
      const passWarnings: string[] = [];
      const clickToPaintMs: Record<string, number | null> = {};

      // Fresh browser context per pass ensures cold page cache (warm browser process).
      // Use mode: "full" so Playwright writes _transferSize, headersSize, and bodySize.
      const context = await browser.newContext({
        recordHar: { path: harPath, mode: "full" },
      });

      await installInPageCollector(context);
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);

      const shapingInfo = await applyCdpShaping(cdp, preset, effectiveShaping);
      recordedShapingMethod = shapingInfo.shapingMethod;
      recordedNotApplied = shapingInfo.notApplied;

      const nodeCollector = await startNodeMetricsCollector(
        cdp,
        HEAP_SAMPLE_INTERVAL_MS
      );

      await executeFlowSteps(page, true, clickToPaintMs, passWarnings);

      // Wait for network idle (500 ms window, capped at SETTLE_TIMEOUT_MS).
      try {
        await page.waitForLoadState("networkidle", {
          timeout: SETTLE_TIMEOUT_MS,
        });
      } catch {
        passWarnings.push(
          `Network did not become idle (${NETWORK_IDLE_MS}ms window) within ${SETTLE_TIMEOUT_MS}ms`
        );
      }

      // Allow one animation frame for buffered observer callbacks to flush.
      await page.evaluate(
        () =>
          new Promise<void>((resolveFrame) => {
            requestAnimationFrame(() => resolveFrame());
          })
      );

      const inPage = await collectInPageMetrics(page);
      passWarnings.push(...inPage.warnings);

      const nodeMetrics = await nodeCollector.stop();
      await cdp.detach();
      await context.close();

      // HAR is flushed only after context.close(); fail loudly if unreadable or mismatched.
      const harTransferredKb = computeHarTransferredKb(harPath);
      checkTransferReconciliation(
        nodeMetrics.totalTransferredKb,
        harTransferredKb,
        HAR_RECONCILE_TOLERANCE_RATIO
      );

      passResults.push({
        pass: passIndex,
        lcpMs: inPage.lcpMs,
        fcpMs: inPage.fcpMs,
        tbtMs: inPage.tbtMs,
        longTaskCount: inPage.longTaskCount,
        clickToPaintMs,
        jsHeapPeakMb: nodeMetrics.jsHeapPeakMb,
        heapSamples: nodeMetrics.heapSamples,
        totalTransferredKb: nodeMetrics.totalTransferredKb,
        harTransferredKb,
        harPath: harFileName,
        warnings: passWarnings,
      });
    }
  } finally {
    await browser.close();
  }

  const lcpAgg = aggregateMetric(
    "lcpMs",
    passResults.map((p) => p.lcpMs),
    { cvThreshold: UNSTABLE_CV_THRESHOLD, minSpread: UNSTABLE_MIN_SPREAD_MS }
  );
  const fcpAgg = aggregateMetric(
    "fcpMs",
    passResults.map((p) => p.fcpMs),
    { cvThreshold: UNSTABLE_CV_THRESHOLD, minSpread: UNSTABLE_MIN_SPREAD_MS }
  );
  const tbtAgg = aggregateMetric(
    "tbtMs",
    passResults.map((p) => p.tbtMs),
    { cvThreshold: UNSTABLE_CV_THRESHOLD, minSpread: UNSTABLE_MIN_SPREAD_MS }
  );
  const heapAgg = aggregateMetric(
    "jsHeapPeakMb",
    passResults.map((p) => p.jsHeapPeakMb),
    { cvThreshold: UNSTABLE_CV_THRESHOLD, minSpread: UNSTABLE_MIN_SPREAD_MB }
  );
  const transferAgg = aggregateMetric(
    "totalTransferredKb",
    passResults.map((p) => p.totalTransferredKb),
    { cvThreshold: UNSTABLE_CV_THRESHOLD, minSpread: UNSTABLE_MIN_SPREAD_KB }
  );

  const clickAgg: Record<string, ReturnType<typeof aggregateMetric>> = {};
  for (const label of [...clickLabels].sort()) {
    clickAgg[label] = aggregateMetric(
      `clickToPaintMs.${label}`,
      passResults.map((p) => p.clickToPaintMs[label] ?? null),
      { cvThreshold: UNSTABLE_CV_THRESHOLD, minSpread: UNSTABLE_MIN_SPREAD_MS }
    );
  }

  const warnings: string[] = [];
  if (!preset.provenance.verified) {
    warnings.push(
      `Preset "${preset.name}" uses unverified placeholder values (provenance.verified=false).`
    );
  }
  for (const agg of [
    lcpAgg,
    fcpAgg,
    tbtAgg,
    heapAgg,
    transferAgg,
    ...Object.values(clickAgg),
  ]) {
    warnings.push(...agg.warnings);
  }
  for (const pass of passResults) {
    for (const w of pass.warnings) {
      warnings.push(`pass ${pass.pass}: ${w}`);
    }
  }

  const environment = buildEnvironmentBlock({
    preset,
    shapingMethod: recordedShapingMethod,
    notApplied: recordedNotApplied,
    chromiumVersion,
    cpuBenchmark,
    heapSampleIntervalMs: HEAP_SAMPLE_INTERVAL_MS,
  });

  const resultsCandidate: Results = {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    flow: {
      name: options.flow.name,
      stepCount: options.flow.steps.length,
    },
    passCount: options.passes,
    warmupPasses,
    unstableCvThreshold: UNSTABLE_CV_THRESHOLD,
    unstableMinSpread: {
      ms: UNSTABLE_MIN_SPREAD_MS,
      kb: UNSTABLE_MIN_SPREAD_KB,
      mb: UNSTABLE_MIN_SPREAD_MB,
    },
    metricDefinitions: METRIC_DEFINITIONS,
    metrics: {
      lcpMs: lcpAgg,
      fcpMs: fcpAgg,
      tbtMs: tbtAgg,
      jsHeapPeakMb: heapAgg,
      totalTransferredKb: transferAgg,
      clickToPaintMs: clickAgg,
    },
    passes: passResults,
    environment,
    warnings,
  };

  // Validate against ResultsSchema BEFORE writing results.json.
  const validated = ResultsSchema.parse(resultsCandidate);
  writeFileSync(
    join(outDir, "results.json"),
    `${JSON.stringify(validated, null, 2)}\n`,
    "utf8"
  );

  return validated;
}
