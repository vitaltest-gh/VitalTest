import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Browser, type CDPSession, type Page } from "playwright";
import {
  isPresetVerified,
  loadPresetWithMeta,
  parsePreset,
  type ParsedPresetResult,
  type Preset,
} from "@vitaltest/presets";
import {
  aggregateMetric,
  UNSTABLE_CV_THRESHOLD,
  UNSTABLE_MIN_SPREAD_KB,
  UNSTABLE_MIN_SPREAD_MB,
  UNSTABLE_MIN_SPREAD_MS,
} from "./aggregate.js";
import { createBlockMatcher, resolveBlockPatterns } from "./blockRequests.js";
import { runCpuBenchmark } from "./benchmark.js";
import { readCgroupLimits } from "./cgroup.js";
import { countLcpIdentityChanges } from "./collect/lcpBreakdown.js";
import {
  armClickMeasure,
  awaitClickMeasure,
  collectInPageMetrics,
  installInPageCollector,
} from "./collect/inPage.js";
import {
  formatTransferReconciliationWarnings,
  HAR_RECONCILE_TOLERANCE_RATIO,
  HEAP_SAMPLE_INTERVAL_MS,
  reconcileTransfer,
  startNodeMetricsCollector,
} from "./collect/nodeMetrics.js";
import { redactHarFileInPlace } from "./redact.js";
import { buildEnvironmentBlock } from "./env.js";
import { writeErrorArtifact } from "./errorArtifact.js";
import { installNetworkTracker } from "./networkQuiet.js";
import type { Flow } from "./flow/schema.js";
import { ResultsSchema, type PassResult, type Results } from "./results.schema.js";
import {
  applyCdpShaping,
  applyCpuOnlyThrottling,
  type ShapingMethod,
} from "./shaping/cdp.js";
import {
  evaluateCpuThrottlePass,
  MAX_CPU_THROTTLE_RETRIES,
  measureCpuProbeBaseline,
  runInPageCpuProbe,
  type CpuThrottleInfo,
} from "./shaping/cpuVerify.js";
import {
  applyNetemShaping,
  probeNetemAvailability,
  type NetemHandle,
} from "./shaping/netem.js";
import {
  evaluateShapingProbeRtt,
  measureDownloadThroughput,
  measureTcpConnectRtt,
  parseProbeTarget,
  SHAPING_PROBE_RTT_RUNS,
  SHAPING_PROBE_RTT_TOLERANCE_RATIO,
  type ShapingProbeResult,
} from "./shaping/probe.js";

/** Network quiet window before finishing a pass (ms). */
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
    `Sum of encodedDataLength from CDP Network.loadingFinished events (KB = bytes / 1024), reconciled against HAR response._transferSize (mode: "full", content: "omit") within ${(HAR_RECONCILE_TOLERANCE_RATIO * 100).toFixed(0)}% tolerance.`,
};

export interface RunOptions {
  flow: Flow;
  presetName?: string;
  presetFile?: string;
  passes: number;
  warmupPasses?: number;
  outDir: string;
  shaping: "auto" | "cdp" | "none" | "netem";
  allowHostShaping?: boolean;
  blockPatterns?: string[];
  blockDefaults?: boolean;
}

export function loadPresetFileWithMeta(filePath: string): ParsedPresetResult {
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read preset file "${filePath}": ${message}`);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(content);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in preset file "${filePath}": ${message}`);
  }

  try {
    return parsePreset(parsedJson);
  } catch (error) {
    if (error && typeof error === "object" && "issues" in error && Array.isArray(error.issues)) {
      const issues = error.issues
        .map((issue: { path?: Array<string | number>; message?: string }) =>
          `${issue.path?.join(".") || "(root)"}: ${issue.message ?? "invalid"}`
        )
        .join("; ");
      throw new Error(`Invalid preset file "${filePath}": ${issues}`);
    }
    throw new Error(
      `Invalid preset file "${filePath}": ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

export function loadPresetFile(filePath: string): Preset {
  return loadPresetFileWithMeta(filePath).preset;
}

const OOM_ERROR_RE =
  /(Target crashed|TargetClosedError|Page crashed|out of memory|OOM|SIGKILL|exit code 137|browser has been closed)/i;

export function isOomSuspectedError(error: unknown, pageCrashed: boolean): boolean {
  if (pageCrashed) return true;
  const message = error instanceof Error ? error.message : String(error);
  return OOM_ERROR_RE.test(message);
}

function getFirstGotoUrl(flow: Flow): string | null {
  const step = flow.steps.find((s) => s.type === "goto");
  return step && step.type === "goto" ? step.url : null;
}

export async function runVitaltest(options: RunOptions): Promise<Results> {
  if (Boolean(options.presetName) === Boolean(options.presetFile)) {
    throw new Error(
      "Provide exactly one of presetName (--preset) or presetFile (--preset-file)."
    );
  }
  const presetOrigin: "builtin" | "custom" = options.presetFile
    ? "custom"
    : "builtin";
  const presetPath: string | null = options.presetFile ?? null;
  const loadedPreset = options.presetFile
    ? loadPresetFileWithMeta(options.presetFile)
    : loadPresetWithMeta(options.presetName!);
  const preset = loadedPreset.preset;
  const presetVerified = loadedPreset.verified;
  const presetWarnings = loadedPreset.warnings;
  const outDir = resolve(options.outDir);
  mkdirSync(outDir, { recursive: true });

  const warmupPasses = options.warmupPasses ?? 1;
  const allowHostShaping = options.allowHostShaping ?? false;
  const appliedLimits = readCgroupLimits();
  const blockMatcher = createBlockMatcher(
    resolveBlockPatterns({
      blockDefaults: options.blockDefaults ?? true,
      customPatterns: options.blockPatterns,
    })
  );
  const isBlockedUrl = (url: string) => blockMatcher.match(url) !== null;

  // Resolve requested shaping mode.
  let effectiveMode: "netem" | "cdp" | "none";
  let shapingFallbackReason: string | null = null;
  if (options.shaping === "netem") {
    effectiveMode = "netem";
  } else if (options.shaping === "cdp") {
    effectiveMode = "cdp";
  } else if (options.shaping === "none") {
    effectiveMode = "none";
  } else {
    const netemAvail = await probeNetemAvailability({ allowHostShaping });
    if (netemAvail.available) {
      effectiveMode = "netem";
    } else {
      effectiveMode = "cdp";
      shapingFallbackReason = netemAvail.reason;
    }
  }

  // Measure host CPU speed BEFORE browser throttling so results stay comparable across machines.
  const cpuBenchmark = runCpuBenchmark();

  const firstGotoUrl = getFirstGotoUrl(options.flow);
  const probeTarget = firstGotoUrl ? parseProbeTarget(firstGotoUrl) : null;

  // Baseline unshaped TCP connect RTT probe (before netem).
  let baselineRttMs: number | null = null;
  if (probeTarget) {
    baselineRttMs = await measureTcpConnectRtt(
      probeTarget.host,
      probeTarget.port,
      SHAPING_PROBE_RTT_RUNS
    );
  }

  let netemHandle: NetemHandle | null = null;
  const netemWarnings: string[] = [];
  let shapingProbe: ShapingProbeResult | null = null;

  const onSigint = () => {
    void (netemHandle?.cleanup() ?? Promise.resolve()).finally(() => {
      process.exit(130);
    });
  };
  const onSigterm = () => {
    void (netemHandle?.cleanup() ?? Promise.resolve()).finally(() => {
      process.exit(143);
    });
  };

  let browser: Browser | null = null;
  let chromiumVersion = "unknown";
  const passResults: PassResult[] = [];
  const clickLabels = new Set<string>();
  let cpuThrottleRetryCount = 0;
  let phase = "init";
  let currentAttempt: number | null = null;
  let recordedShapingMethod: ShapingMethod =
    effectiveMode === "netem"
      ? "netem"
      : effectiveMode === "cdp"
        ? "cdp-emulation"
        : "none";
  let recordedNotApplied: string[] = [];

  try {
    if (effectiveMode === "netem") {
      phase = "shaping";
      process.once("SIGINT", onSigint);
      process.once("SIGTERM", onSigterm);
      netemHandle = await applyNetemShaping(preset, {
        allowHostShaping,
        targetHostname: probeTarget?.host,
      });
      netemWarnings.push(...netemHandle.plan.warnings);
    }

    // Shaped (or unshaped for mode "none") TCP connect RTT + download throughput probe.
    phase = "probe";
    if (probeTarget && firstGotoUrl) {
      const probeWarnings: string[] = [];
      let shapedRttMs: number | null = null;
      let rttDeltaPct: number | null = null;
      let achievedDownloadKbps: number | null = null;
      let downloadProbeUrl: string | null = null;
      let downloadProbeBytes: number | null = null;

      if (effectiveMode === "netem") {
        shapedRttMs = await measureTcpConnectRtt(
          probeTarget.host,
          probeTarget.port,
          SHAPING_PROBE_RTT_RUNS
        );
        const rttEval = evaluateShapingProbeRtt(
          shapedRttMs,
          preset.network.rttMs,
          SHAPING_PROBE_RTT_TOLERANCE_RATIO
        );
        rttDeltaPct = rttEval.rttDeltaPct;
        if (rttEval.warning) {
          probeWarnings.push(rttEval.warning);
        }

        const dl = await measureDownloadThroughput(firstGotoUrl);
        downloadProbeUrl = dl.url;
        downloadProbeBytes = dl.bytes;
        achievedDownloadKbps = dl.achievedDownloadKbps;
        if (dl.warning) {
          probeWarnings.push(dl.warning);
        }
      } else if (effectiveMode === "none") {
        const dl = await measureDownloadThroughput(firstGotoUrl);
        downloadProbeUrl = dl.url;
        downloadProbeBytes = dl.bytes;
        achievedDownloadKbps = dl.achievedDownloadKbps;
        if (dl.warning) {
          probeWarnings.push(dl.warning);
        }
      } else {
        probeWarnings.push(
          "CDP emulation applies only inside Chromium; Node-side TCP/HTTP probe cannot measure CDP throttling."
        );
      }

      shapingProbe = {
        probeTarget: `${probeTarget.host}:${probeTarget.port}`,
        downloadProbeUrl,
        baselineRttMs,
        shapedRttMs,
        expectedRttMs: preset.network.rttMs,
        rttDeltaPct,
        achievedDownloadKbps,
        expectedDownloadKbps: preset.network.downloadKbps,
        downloadProbeBytes,
        warnings: probeWarnings,
      };
    }

    // Keep the browser process warm across warmup and measured passes so Chromium
    // process/GPU/JIT startup overhead does not skew the first measured pass, while
    // creating a brand-new BrowserContext on every pass so HTTP cache, cookies, and
    // storage start completely cold.
    browser = await chromium.launch({ headless: true });
    chromiumVersion = browser.version();

    const shouldVerifyCpuThrottle =
      effectiveMode !== "none" && preset.device.cpuSlowdown > 1;
    // Load the same fixture origin (root path avoids triggering ?weight=heavy busy loops)
    // for the per-pass interleaved unthrottled baseline.
    const baselineOriginUrl = firstGotoUrl
      ? new URL("/", firstGotoUrl).toString()
      : "about:blank";

    const executeFlowSteps = async (
      page: Page,
      recordClicks: boolean,
      clickToPaintMs: Record<string, number | null>,
      passWarnings: string[],
      onFirstGoto?: () => Promise<void>
    ): Promise<{ documentStatus: number | null }> => {
      let ranFirstGoto = false;
      let documentStatus: number | null = null;
      for (const step of options.flow.steps) {
        if (step.type === "goto") {
          const response = await page.goto(step.url, {
            waitUntil: "load",
            timeout: SETTLE_TIMEOUT_MS,
          });
          if (!ranFirstGoto) {
            ranFirstGoto = true;
            documentStatus = response ? response.status() : null;
            if (onFirstGoto) {
              await onFirstGoto();
            }
          }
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
      return { documentStatus };
    };

    const applyActiveShaping = async (cdp: CDPSession) => {
      if (effectiveMode === "netem") {
        // Network shaping is active in the kernel via tc netem; only apply CPU throttling via CDP.
        return applyCpuOnlyThrottling(cdp, preset, appliedLimits, netemWarnings);
      }
      return applyCdpShaping(cdp, preset, effectiveMode, appliedLimits);
    };

    // Discarded warmup passes: warm browser process, fresh cold-cache context each pass.
    phase = "warmup";
    for (let warmupIndex = 1; warmupIndex <= warmupPasses; warmupIndex += 1) {
      const context = await browser.newContext();
      const page = await context.newPage();
      const warmupTracker = installNetworkTracker(page);
      const cdp = await context.newCDPSession(page);

      const shapingInfo = await applyActiveShaping(cdp);
      recordedShapingMethod = shapingInfo.shapingMethod;
      recordedNotApplied = shapingInfo.notApplied;

      try {
        await executeFlowSteps(page, false, {}, []);
        await warmupTracker.waitForNetworkQuiet({
          quietMs: NETWORK_IDLE_MS,
          timeoutMs: SETTLE_TIMEOUT_MS,
        });
      } finally {
        warmupTracker.detach();
        await cdp.detach();
        await context.close();
      }
    }

    const maxAttempts = options.passes + (shouldVerifyCpuThrottle ? MAX_CPU_THROTTLE_RETRIES : 0);
    let validPassCount = 0;
    const invalidHarDir = join(outDir, "invalid");
    phase = "measure";

    for (let passIndex = 1; validPassCount < options.passes && passIndex <= maxAttempts; passIndex += 1) {
      currentAttempt = passIndex;
      if (passIndex > options.passes) {
        cpuThrottleRetryCount += 1;
      }
      const harFileName = `pass-${passIndex}.har`;
      const harPath = join(outDir, harFileName);
      let recordedHarPath = harFileName;
      const passWarnings: string[] = [];
      const clickToPaintMs: Record<string, number | null> = {};
      let pageCrashed = false;
      let preCpuProbeMs: number | null = null;
      let postCpuProbeMs: number | null = null;

      // Measure a fresh unthrottled baseline on the same origin immediately before
      // every throttled attempt (including retries) so cold-start noise cannot corrupt ratios.
      const cpuProbeBaselineMs = shouldVerifyCpuThrottle
        ? await measureCpuProbeBaseline(browser, baselineOriginUrl)
        : null;

      // Fresh browser context per pass ensures cold page cache (warm browser process).
      // Use mode: "full" so Playwright writes _transferSize, headersSize, and bodySize,
      // and content: "omit" so large response bodies are not embedded in the HAR.
      const context = await browser.newContext({
        recordHar: { path: harPath, mode: "full", content: "omit" },
      });

      let nodeCollector: Awaited<ReturnType<typeof startNodeMetricsCollector>> | null =
        null;
      let cdp: Awaited<ReturnType<typeof context.newCDPSession>> | null = null;
      let networkTracker: ReturnType<typeof installNetworkTracker> | null = null;
      let settleReason: "idle" | "timeout" | null = null;
      let settleMs: number | null = null;
      let ignoredInFlight: Record<string, number> = {};
      let inFlightRequests: string[] = [];

      try {
        if (blockMatcher.patterns.length > 0) {
          await context.route("**/*", async (route) => {
            if (isBlockedUrl(route.request().url())) {
              await route.abort("blockedbyclient");
              return;
            }
            await route.continue();
          });
        }
        await installInPageCollector(context);
        const page = await context.newPage();
        page.on("crash", () => {
          pageCrashed = true;
        });
        // Install BEFORE the first navigation and keep alive for the whole pass.
        networkTracker = installNetworkTracker(page);
        cdp = await context.newCDPSession(page);

        const shapingInfo = await applyActiveShaping(cdp);
        recordedShapingMethod = shapingInfo.shapingMethod;
        recordedNotApplied = shapingInfo.notApplied;

        nodeCollector = await startNodeMetricsCollector(
          cdp,
          HEAP_SAMPLE_INTERVAL_MS,
          { isBlockedUrl }
        );

        const flowMeta = await executeFlowSteps(
          page,
          true,
          clickToPaintMs,
          passWarnings,
          shouldVerifyCpuThrottle
            ? async () => {
                preCpuProbeMs = await runInPageCpuProbe(page, undefined, true);
              }
            : undefined
        );

        // Wait for counted http/https requests to stay quiet for NETWORK_IDLE_MS.
        const settle = await networkTracker.waitForNetworkQuiet({
          quietMs: NETWORK_IDLE_MS,
          timeoutMs: SETTLE_TIMEOUT_MS,
        });
        settleReason = settle.reason;
        settleMs = settle.settleMs;
        ignoredInFlight = settle.ignoredInFlight;
        inFlightRequests = settle.inFlightUrls;
        if (settle.reason === "timeout") {
          const inFlightLabel =
            inFlightRequests.length > 0
              ? ` Still in flight: ${inFlightRequests.join(", ")}`
              : " (no pending counted requests tracked)";
          passWarnings.push(
            `Network did not become quiet (${NETWORK_IDLE_MS}ms window) within ${SETTLE_TIMEOUT_MS}ms (settleReason=timeout, settleMs=${settleMs}).${inFlightLabel}`
          );
        }
        networkTracker.detach();
        networkTracker = null;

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
        nodeCollector = null;

        // Post-flow CPU probe runs AFTER metrics and heap sampling finish so it
        // does not perturb LCP, TBT, JS heap peak, or network transfer totals.
        if (shouldVerifyCpuThrottle) {
          postCpuProbeMs = await runInPageCpuProbe(page, undefined, false);
        }

        const cpuThrottle = evaluateCpuThrottlePass({
          requestedRate:
            effectiveMode === "none" ? 1 : preset.device.cpuSlowdown,
          shapingMethod: recordedShapingMethod,
          baselineMs: cpuProbeBaselineMs,
          preMs: preCpuProbeMs,
          postMs: postCpuProbeMs,
        });

        await cdp.detach();
        cdp = null;
        await context.close();

        // Minimize + redact HAR immediately after context.close(), before reconciliation or invalid/ move.
        if (existsSync(harPath)) {
          redactHarFileInPlace(harPath);
        }

        // HAR is flushed only after context.close(); reconcile without throwing so
        // real-page anomalies record MISMATCH and suppress only totalTransferredKb.
        const transferReconciliation = reconcileTransfer(
          nodeMetrics.totalTransferredKb,
          harPath,
          HAR_RECONCILE_TOLERANCE_RATIO,
          { isBlockedUrl }
        );
        const transferVerified = transferReconciliation.status !== "MISMATCH";
        passWarnings.push(
          ...formatTransferReconciliationWarnings(
            transferReconciliation,
            HAR_RECONCILE_TOLERANCE_RATIO
          )
        );

        const isValid = cpuThrottle.cpuThrottleVerified;
        if (!isValid && cpuThrottle.invalidReason) {
          passWarnings.push(
            `INVALID PASS (excluded from median): ${cpuThrottle.invalidReason}`
          );
          if (existsSync(harPath)) {
            mkdirSync(invalidHarDir, { recursive: true });
            renameSync(harPath, join(invalidHarDir, harFileName));
            recordedHarPath = `invalid/${harFileName}`;
          }
        } else {
          validPassCount += 1;
        }

        passResults.push({
          pass: passIndex,
          attempt: passIndex,
          valid: isValid,
          invalidReason: isValid ? null : cpuThrottle.invalidReason,
          lcpMs: inPage.lcpMs,
          fcpMs: inPage.fcpMs,
          tbtMs: inPage.tbtMs,
          longTaskCount: inPage.longTaskCount,
          longTaskTotalMs: inPage.longTaskTotalMs,
          lcpDiagnostics: inPage.lcpDiagnostics,
          clickToPaintMs,
          jsHeapPeakMb: nodeMetrics.jsHeapPeakMb,
          heapSamples: nodeMetrics.heapSamples,
          totalTransferredKb: nodeMetrics.totalTransferredKb,
          harTransferredKb: transferReconciliation.harKb,
          transferVerified,
          transferReconciliation,
          settleReason,
          settleMs,
          ignoredInFlight,
          inFlightRequests,
          documentStatus: flowMeta.documentStatus,
          requestCount: nodeMetrics.requestCount,
          harPath: recordedHarPath,
          cpuThrottle,
          oomSuspected: false,
          error: null,
          warnings: passWarnings,
        });
      } catch (passError) {
        if (networkTracker) {
          networkTracker.detach();
          networkTracker = null;
        }
        const oomSuspected = isOomSuspectedError(passError, pageCrashed);
        const rawMsg =
          passError instanceof Error ? passError.message : String(passError);
        const errorMsg = oomSuspected
          ? `Chromium crashed or closed unexpectedly (OOM suspected under memory cap ${appliedLimits.memoryMb ?? "none"} MB): ${rawMsg}`
          : rawMsg;

        if (nodeCollector) {
          try {
            await nodeCollector.stop();
          } catch {
            // ignore teardown error after crash
          }
        }
        if (cdp) {
          try {
            await cdp.detach();
          } catch {
            // ignore teardown error after crash
          }
        }
        try {
          await context.close();
        } catch {
          // ignore teardown error after crash
        }

        if (existsSync(harPath)) {
          redactHarFileInPlace(harPath);
        }

        const failedCpuThrottle: CpuThrottleInfo = evaluateCpuThrottlePass({
          requestedRate:
            effectiveMode === "none" ? 1 : preset.device.cpuSlowdown,
          shapingMethod: recordedShapingMethod,
          baselineMs: cpuProbeBaselineMs,
          preMs: preCpuProbeMs,
          postMs: postCpuProbeMs,
        });

        if (existsSync(harPath)) {
          mkdirSync(invalidHarDir, { recursive: true });
          renameSync(harPath, join(invalidHarDir, harFileName));
          recordedHarPath = `invalid/${harFileName}`;
        }

        passWarnings.push(errorMsg);
        passResults.push({
          pass: passIndex,
          attempt: passIndex,
          valid: false,
          invalidReason: errorMsg,
          lcpMs: null,
          fcpMs: null,
          tbtMs: null,
          longTaskCount: 0,
          longTaskTotalMs: null,
          lcpDiagnostics: null,
          clickToPaintMs,
          jsHeapPeakMb: null,
          heapSamples: 0,
          totalTransferredKb: null,
          harTransferredKb: null,
          transferVerified: false,
          transferReconciliation: null,
          settleReason,
          settleMs,
          ignoredInFlight,
          inFlightRequests,
          documentStatus: null,
          requestCount: 0,
          harPath: recordedHarPath,
          cpuThrottle: failedCpuThrottle,
          oomSuspected,
          error: errorMsg,
          warnings: passWarnings,
        });

        // If this wasn't a suspected OOM crash (e.g. HAR mismatch or selector error), fail loudly.
        if (!oomSuspected) {
          throw passError;
        }
      }
    }
  } catch (fatalError) {
    writeErrorArtifact(outDir, "run-error.json", fatalError, {
      phase,
      side: null,
      attempt: currentAttempt,
      partialPasses: passResults,
    });
    throw fatalError;
  } finally {
    if (browser) {
      await browser.close();
    }
    if (netemHandle) {
      await netemHandle.cleanup();
    }
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
  }

  phase = "finalize";

  const validPasses = passResults.filter(
    (p) => !p.oomSuspected && p.error === null && p.cpuThrottle.cpuThrottleVerified
  );
  const insufficientValidPasses = validPasses.length < options.passes;
  const suppressMedian = <T extends ReturnType<typeof aggregateMetric>>(agg: T): T =>
    insufficientValidPasses ? { ...agg, median: null } : agg;

  const lcpAgg = suppressMedian(
    aggregateMetric(
      "lcpMs",
      validPasses.map((p) => p.lcpMs),
      { cvThreshold: UNSTABLE_CV_THRESHOLD, minSpread: UNSTABLE_MIN_SPREAD_MS }
    )
  );
  const fcpAgg = suppressMedian(
    aggregateMetric(
      "fcpMs",
      validPasses.map((p) => p.fcpMs),
      { cvThreshold: UNSTABLE_CV_THRESHOLD, minSpread: UNSTABLE_MIN_SPREAD_MS }
    )
  );
  const tbtAgg = suppressMedian(
    aggregateMetric(
      "tbtMs",
      validPasses.map((p) => p.tbtMs),
      { cvThreshold: UNSTABLE_CV_THRESHOLD, minSpread: UNSTABLE_MIN_SPREAD_MS }
    )
  );
  const heapAgg = suppressMedian(
    aggregateMetric(
      "jsHeapPeakMb",
      validPasses.map((p) => p.jsHeapPeakMb),
      { cvThreshold: UNSTABLE_CV_THRESHOLD, minSpread: UNSTABLE_MIN_SPREAD_MB }
    )
  );
  const transferAgg = suppressMedian(
    aggregateMetric(
      "totalTransferredKb",
      validPasses.map((p) => p.totalTransferredKb),
      { cvThreshold: UNSTABLE_CV_THRESHOLD, minSpread: UNSTABLE_MIN_SPREAD_KB }
    )
  );

  const clickAgg: Record<string, ReturnType<typeof aggregateMetric>> = {};
  for (const label of [...clickLabels].sort()) {
    clickAgg[label] = suppressMedian(
      aggregateMetric(
        `clickToPaintMs.${label}`,
        validPasses.map((p) => p.clickToPaintMs[label] ?? null),
        { cvThreshold: UNSTABLE_CV_THRESHOLD, minSpread: UNSTABLE_MIN_SPREAD_MS }
      )
    );
  }

  const warnings: string[] = [];
  if (insufficientValidPasses) {
    warnings.push(
      `INSUFFICIENT VALID PASSES: only ${validPasses.length}/${options.passes} pass(es) passed CPU throttle verification after ${cpuThrottleRetryCount} retry(ies) (cap: ${MAX_CPU_THROTTLE_RETRIES}). Medians are suppressed (null) instead of reporting misleading numbers.`
    );
  } else if (cpuThrottleRetryCount > 0) {
    warnings.push(
      `Replaced ${cpuThrottleRetryCount} invalid pass(es) whose effective CPU slowdown failed verification.`
    );
  }
  const lcpIdChanges = countLcpIdentityChanges(
    validPasses.map((p) => p.lcpDiagnostics)
  );
  if (lcpIdChanges.changedPasses > 0) {
    warnings.push(
      `LCP element identity changed across passes (${lcpIdChanges.distinctCount} distinct elements, ${lcpIdChanges.changedPasses} pass(es) differed): ${lcpIdChanges.identities.join(" | ")}`
    );
  }
  warnings.push(...presetWarnings);
  if (!presetVerified || !isPresetVerified(preset)) {
    warnings.push(
      `Preset "${preset.name}" is not fully verified (one or more network fields are assumptions).`
    );
  }
  if (shapingFallbackReason) {
    warnings.push(
      `Shaping mode "auto" fell back to cdp-emulation: ${shapingFallbackReason}`
    );
  }
  warnings.push(...netemWarnings);
  if (shapingProbe) {
    warnings.push(...shapingProbe.warnings);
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
    presetOrigin,
    presetPath,
    presetSourceSchemaVersion: loadedPreset.sourceSchemaVersion,
    shapingMethod: recordedShapingMethod,
    shapingFallbackReason,
    appliedLimits,
    notApplied: recordedNotApplied,
    shapingProbe,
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
    validPassCount: validPasses.length,
    cpuThrottleRetryCount,
    insufficientValidPasses,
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
