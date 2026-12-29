import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Browser, type CDPSession, type Page } from "playwright";
import { isPresetVerified, loadPresetWithMeta } from "@vitaltest/presets";
import {
  createBlockMatcher,
  resolveBlockPatterns,
} from "./blockRequests.js";
import { runCpuBenchmark } from "./benchmark.js";
import {
  evaluateTargetHealth,
  evaluateTargetHealthAcrossPasses,
  type SideTargetHealth,
} from "./targetHealth.js";
import { checkOriginBlockedIps, isBlockedIp } from "./ipGuard.js";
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
import { writeErrorArtifact } from "./errorArtifact.js";
import { installNetworkTracker } from "./networkQuiet.js";
import {
  CLICK_METRIC_RULE,
  COMPARE_CONFIRM_EXTRA_PAIRS,
  COMPARE_LOW_LOSS_MAX_PCT,
  COMPARE_MAX_CONFIRM_EXTRA_PAIRS,
  COMPARE_SEPARATION_ALPHA,
  METRIC_RULES,
} from "./compareConfig.js";
import {
  buildAbbaSchedule,
  buildCompareMetricRow,
  computeMedian,
  computeOverallVerdict,
  formatCompareMarkdown,
  getLossRegime,
  isActionableVerdict,
  type CompareSide,
} from "./compareCore.js";
import {
  CompareResultSchema,
  type ComparePassRecord,
  type CompareResult,
} from "./compare.schema.js";
import { buildEnvironmentBlock } from "./env.js";
import { loadFlow, urlToFlow, type Flow } from "./flow/schema.js";
import {
  parseHeaderOriginsEnv,
  parseHeadersFromEnv,
  redactHarFileInPlace,
  redactQueryParams,
  redactSecretsText,
  shouldApplyHeadersToUrl,
} from "./redact.js";
import { computeResourceDiffFromHarFiles } from "./resourceDiff.js";
import {
  isOomSuspectedError,
  loadPresetFileWithMeta,
  NETWORK_IDLE_MS,
  SETTLE_TIMEOUT_MS,
} from "./run.js";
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

export interface CompareOptions {
  baseFlow: Flow;
  headFlow: Flow;
  presetName?: string;
  presetFile?: string;
  pairs: number;
  maxParallel?: number;
  outDir: string;
  shaping: "auto" | "cdp" | "none" | "netem";
  allowHostShaping?: boolean;
  baseRef?: string;
  headRef?: string;
  runUrl?: string;
  blockPatterns?: string[];
  blockDefaults?: boolean;
}

function buildCompareContext(options: {
  baseUrl: string | null;
  headUrl: string | null;
  baseRef?: string;
  headRef?: string;
  flowName: string;
  runUrl?: string;
}) {
  const envBaseRef = process.env.VITALTEST_BASE_REF?.trim() || undefined;
  const envHeadRef = process.env.VITALTEST_HEAD_REF?.trim() || undefined;
  const envBaseLabel = process.env.VITALTEST_BASE_LABEL?.trim() || undefined;
  const envHeadLabel = process.env.VITALTEST_HEAD_LABEL?.trim() || undefined;
  const envRunUrl = process.env.VITALTEST_RUN_URL?.trim() || undefined;
  const envRepoUrl = process.env.VITALTEST_REPO_URL?.trim() || undefined;
  const ghRunUrl =
    process.env.GITHUB_SERVER_URL &&
    process.env.GITHUB_REPOSITORY &&
    process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : undefined;
  const ghRepoUrl =
    process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}`
      : undefined;

  const baseRef = options.baseRef?.trim() || envBaseRef;
  const headRef = options.headRef?.trim() || envHeadRef;
  const runUrl = options.runUrl?.trim() || envRunUrl || ghRunUrl;
  const repoUrl = envRepoUrl || ghRepoUrl;

  const ctx: {
    baseUrl?: string;
    headUrl?: string;
    baseLabel?: string;
    headLabel?: string;
    baseRef?: string;
    headRef?: string;
    flowName?: string;
    runUrl?: string;
    repoUrl?: string;
  } = {};
  if (options.baseUrl) ctx.baseUrl = options.baseUrl;
  if (options.headUrl) ctx.headUrl = options.headUrl;
  if (envBaseLabel) ctx.baseLabel = envBaseLabel;
  if (envHeadLabel) ctx.headLabel = envHeadLabel;
  if (baseRef) ctx.baseRef = baseRef;
  if (headRef) ctx.headRef = headRef;
  if (options.flowName) ctx.flowName = options.flowName;
  if (runUrl) ctx.runUrl = runUrl;
  if (repoUrl) ctx.repoUrl = repoUrl;
  return Object.keys(ctx).length > 0 ? ctx : undefined;
}

export function resolveTargetToFlow(input: string): Flow {
  if (/^https?:\/\//i.test(input)) {
    return urlToFlow(input);
  }
  return loadFlow(input);
}

function getFirstGotoUrl(flow: Flow): string | null {
  const step = flow.steps.find((s) => s.type === "goto");
  return step && step.type === "goto" ? step.url : null;
}

function getPassMetricValue(
  pass: ComparePassRecord,
  metric: string
): number | null {
  switch (metric) {
    case "lcpMs":
      return pass.lcpMs;
    case "fcpMs":
      return pass.fcpMs;
    case "tbtMs":
      return pass.tbtMs;
    case "longTaskCount":
      return pass.longTaskCount;
    case "longTaskTotalMs":
      return pass.longTaskTotalMs;
    case "totalTransferredKb":
      return pass.totalTransferredKb;
    case "jsHeapPeakMb":
      return pass.jsHeapPeakMb;
    default:
      if (metric.startsWith("clickToPaintMs.")) {
        const label = metric.slice("clickToPaintMs.".length);
        return pass.clickToPaintMs[label] ?? null;
      }
      return null;
  }
}

export async function compareVitaltest(
  options: CompareOptions
): Promise<CompareResult> {
  if ((options.maxParallel ?? 1) > 1) {
    throw new Error(
      `Politeness guard: --max-parallel=${options.maxParallel} is not allowed (maximum is 1).`
    );
  }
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
  const lossRegime = getLossRegime(preset.network.packetLossPct);

  const outDir = resolve(options.outDir);
  mkdirSync(outDir, { recursive: true });
  const invalidHarDir = join(outDir, "invalid");

  const allowHostShaping = options.allowHostShaping ?? false;
  const appliedLimits = readCgroupLimits();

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

  const cpuBenchmark = runCpuBenchmark();
  const baseFirstGotoUrl = getFirstGotoUrl(options.baseFlow);
  const headFirstGotoUrl = getFirstGotoUrl(options.headFlow);
  const extraHeaders = parseHeadersFromEnv(process.env);
  const extraHeaderNames = Object.keys(extraHeaders);
  const extraHeaderSecretValues = Object.values(extraHeaders);
  const blockDefaults = options.blockDefaults ?? true;
  const resolvedBlockPatterns = resolveBlockPatterns({
    blockDefaults,
    customPatterns: options.blockPatterns,
  });
  const blockMatcher = createBlockMatcher(resolvedBlockPatterns);
  const isBlockedUrl = (url: string) => blockMatcher.match(url) !== null;
  const blockedCounts: Record<CompareSide, number> = { base: 0, head: 0 };
  const matchedBlockPatterns = new Set<string>();
  const firstHealthBySide: Record<CompareSide, SideTargetHealth | null> = {
    base: null,
    head: null,
  };
  const allowedHeaderOrigins =
    extraHeaderNames.length > 0
      ? parseHeaderOriginsEnv(process.env.VITALTEST_HEADER_ORIGINS, [
          baseFirstGotoUrl,
          headFirstGotoUrl,
        ])
      : new Set<string>();
  const redactText = (text: string) =>
    redactSecretsText(text, extraHeaderSecretValues);
  const probeUrlOverride = process.env.VITALTEST_PROBE_URL?.trim() || null;
  const allowPrivateTargets = process.env.VITALTEST_ALLOW_PRIVATE_TARGETS === "true";
  const showTitles = process.env.VITALTEST_SHOW_TITLES === "true";
  const probeSource: "sidecar" | "target-fallback" = probeUrlOverride
    ? "sidecar"
    : "target-fallback";
  const effectiveProbeUrl = probeUrlOverride ?? baseFirstGotoUrl;
  const probeTarget = effectiveProbeUrl ? parseProbeTarget(effectiveProbeUrl) : null;

  let baselineRttMs: number | null = null;
  if (probeTarget) {
    baselineRttMs = await measureTcpConnectRtt(
      probeTarget.host,
      probeTarget.port,
      SHAPING_PROBE_RTT_RUNS
    );
  }

  const phaseTimings: {
    shapingMs?: number;
    probeMs?: number;
    warmupMs?: number;
    passesMs?: number;
    confirmMs?: number;
    finalizeMs?: number;
  } = {};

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
  const passResults: ComparePassRecord[] = [];
  const clickLabels = new Set<string>();
  let recordedShapingMethod: ShapingMethod =
    effectiveMode === "netem"
      ? "netem"
      : effectiveMode === "cdp"
        ? "cdp-emulation"
        : "none";
  let recordedNotApplied: string[] = [];

  const sideState: Record<
    CompareSide,
    {
      flow: Flow;
      baselineOriginUrl: string;
      remainingRetries: number;
      totalAttempts: number;
      retryCount: number;
      validPassCount: number;
    }
  > = {
    base: {
      flow: options.baseFlow,
      baselineOriginUrl: baseFirstGotoUrl
        ? new URL("/", baseFirstGotoUrl).toString()
        : "about:blank",
      remainingRetries: MAX_CPU_THROTTLE_RETRIES,
      totalAttempts: 0,
      retryCount: 0,
      validPassCount: 0,
    },
    head: {
      flow: options.headFlow,
      baselineOriginUrl: headFirstGotoUrl
        ? new URL("/", headFirstGotoUrl).toString()
        : "about:blank",
      remainingRetries: MAX_CPU_THROTTLE_RETRIES,
      totalAttempts: 0,
      retryCount: 0,
      validPassCount: 0,
    },
  };

  let globalPassSeq = 0;
  let confirmOnFlagTriggered = false;
  let confirmExtraPairsRun = 0;
  let phase = "init";
  let currentSide: CompareSide | null = null;
  let currentAttempt: number | null = null;

  try {
    if (effectiveMode === "netem") {
      phase = "shaping";
      const tShaping = Date.now();
      process.once("SIGINT", onSigint);
      process.once("SIGTERM", onSigterm);
      netemHandle = await applyNetemShaping(preset, {
        allowHostShaping,
        targetHostname: probeTarget?.host,
      });
      netemWarnings.push(...netemHandle.plan.warnings);
      phaseTimings.shapingMs = Date.now() - tShaping;
    }

    phase = "probe";
    const tProbe = Date.now();

    if (probeTarget && effectiveProbeUrl) {
      const probeWarnings: string[] = [];
      if (probeSource === "target-fallback") {
        probeWarnings.push(
          "No VITALTEST_PROBE_URL sidecar configured; shaping probe fell back to the target URL."
        );
      }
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

        const dl = await measureDownloadThroughput(
          effectiveProbeUrl,
          undefined,
          probeUrlOverride
        );
        downloadProbeUrl = dl.url;
        downloadProbeBytes = dl.bytes;
        achievedDownloadKbps = dl.achievedDownloadKbps;
        if (dl.warning) {
          probeWarnings.push(dl.warning);
        }
      } else if (effectiveMode === "none") {
        const dl = await measureDownloadThroughput(
          effectiveProbeUrl,
          undefined,
          probeUrlOverride
        );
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
        probeSource,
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
    phaseTimings.probeMs = Date.now() - tProbe;

    browser = await chromium.launch({ headless: true });
    chromiumVersion = browser.version();

    const shouldVerifyCpuThrottle =
      effectiveMode !== "none" && preset.device.cpuSlowdown > 1;

    const executeFlowSteps = async (
      flow: Flow,
      page: Page,
      recordClicks: boolean,
      clickToPaintMs: Record<string, number | null>,
      passWarnings: string[],
      onFirstGoto?: () => Promise<void>
    ): Promise<{
      documentStatus: number | null;
      documentOrigin: string | null;
      documentTitle: string | null;
      documentBytes: number | null;
      requestedUrl: string | null;
      finalUrl: string | null;
    }> => {
      let ranFirstGoto = false;
      let documentStatus: number | null = null;
      let documentOrigin: string | null = null;
      let documentTitle: string | null = null;
      let documentBytes: number | null = null;
      let requestedUrl: string | null = null;
      let finalUrl: string | null = null;
      for (const step of flow.steps) {
        if (step.type === "goto") {
          const response = await page.goto(step.url, {
            waitUntil: "load",
            timeout: SETTLE_TIMEOUT_MS,
          });
          if (!ranFirstGoto) {
            ranFirstGoto = true;
            requestedUrl = step.url;
            documentStatus = response ? response.status() : null;
            finalUrl = response ? response.url() : page.url();
            try {
              documentOrigin = new URL(finalUrl).origin;
            } catch {
              documentOrigin = null;
            }
            try {
              documentTitle = await page.title();
            } catch {
              documentTitle = null;
            }
            if (!allowPrivateTargets && response) {
              try {
                const srv = await response.serverAddr();
                if (srv?.ipAddress && isBlockedIp(srv.ipAddress)) {
                  passWarnings.push(
                    `SEC-01 warning: final document serverAddr() resolved to private/reserved IP ${srv.ipAddress}.`
                  );
                }
              } catch {
                // serverAddr unavailable on cached/synthetic responses
              }
            }
            if (!allowPrivateTargets && documentOrigin) {
              const blockedIps = await checkOriginBlockedIps(documentOrigin);
              if (blockedIps.length > 0) {
                passWarnings.push(
                  `SEC-01 warning: final document origin ${documentOrigin} resolved to private/reserved IP(s): ${blockedIps.join(", ")}.`
                );
              }
            }
            try {
              if (response) {
                const body = await response.body();
                documentBytes = body.byteLength;
              } else {
                const html = await page.content();
                documentBytes = Buffer.byteLength(html, "utf8");
              }
            } catch {
              try {
                const html = await page.content();
                documentBytes = Buffer.byteLength(html, "utf8");
              } catch {
                documentBytes = null;
              }
            }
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
      return {
        documentStatus,
        documentOrigin,
        documentTitle,
        documentBytes,
        requestedUrl,
        finalUrl,
      };
    };

    const applyActiveShaping = async (cdp: CDPSession) => {
      if (effectiveMode === "netem") {
        return applyCpuOnlyThrottling(cdp, preset, appliedLimits, netemWarnings);
      }
      return applyCdpShaping(cdp, preset, effectiveMode, appliedLimits);
    };

    const installContextRoutes = async (
      ctx: Awaited<ReturnType<Browser["newContext"]>>,
      onBlocked?: (matchedPattern: string) => void
    ) => {
      if (
        extraHeaderNames.length === 0 &&
        blockMatcher.patterns.length === 0
      ) {
        return;
      }
      await ctx.route("**/*", async (route) => {
        const req = route.request();
        const url = req.url();
        const matched = blockMatcher.match(url);
        if (matched !== null) {
          onBlocked?.(matched);
          await route.abort("blockedbyclient");
          return;
        }
        if (
          extraHeaderNames.length > 0 &&
          shouldApplyHeadersToUrl(url, allowedHeaderOrigins)
        ) {
          // Fetch manually with maxRedirects: 0 so custom secret headers are NOT
          // forwarded by Chromium across a server-side redirect to a third-party origin.
          let targetUrl = url;
          let method = req.method();
          let postData = req.postDataBuffer() ?? undefined;
          let headers = { ...req.headers(), ...extraHeaders };
          let resp = await route.fetch({
            url: targetUrl,
            method,
            headers,
            postData,
            maxRedirects: 0,
          });
          for (let hop = 0; hop < 10; hop += 1) {
            const status = resp.status();
            const loc = resp.headers()["location"];
            if (
              !loc ||
              (status !== 301 &&
                status !== 302 &&
                status !== 303 &&
                status !== 307 &&
                status !== 308)
            ) {
              break;
            }
            let nextUrl: string;
            try {
              nextUrl = new URL(loc, targetUrl).toString();
            } catch {
              break;
            }
            if (!shouldApplyHeadersToUrl(nextUrl, allowedHeaderOrigins)) {
              // Hand the 3xx back to Chromium so the cross-origin hop omits secret headers.
              break;
            }
            targetUrl = nextUrl;
            if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
              method = "GET";
              postData = undefined;
            }
            resp = await route.fetch({
              url: targetUrl,
              method,
              headers,
              postData,
              maxRedirects: 0,
            });
          }
          await route.fulfill({ response: resp });
          return;
        }
        await route.continue();
      });
    };

    // One discarded warmup pass per side (base, then head) on the warm browser process.
    phase = "warmup";
    const tWarmup = Date.now();
    for (const side of ["base", "head"] as const) {
      currentSide = side;
      currentAttempt = 0;
      const context = await browser.newContext();
      await installContextRoutes(context);
      const page = await context.newPage();
      const warmupTracker = installNetworkTracker(page);
      const cdp = await context.newCDPSession(page);

      const shapingInfo = await applyActiveShaping(cdp);
      recordedShapingMethod = shapingInfo.shapingMethod;
      recordedNotApplied = shapingInfo.notApplied;

      try {
        const meta = await executeFlowSteps(
          sideState[side].flow,
          page,
          false,
          {},
          []
        );
        if (meta.requestedUrl && meta.finalUrl) {
          let reqOrigin = "";
          try {
            reqOrigin = new URL(meta.requestedUrl).origin;
          } catch {
            reqOrigin = meta.requestedUrl;
          }
          firstHealthBySide[side] = {
            requestedUrl: meta.requestedUrl,
            requestedOrigin: reqOrigin,
            finalUrl: meta.finalUrl,
            finalOrigin: meta.documentOrigin ?? meta.finalUrl,
            status: meta.documentStatus,
            title: meta.documentTitle ?? "",
            documentBytes: meta.documentBytes,
          };
        }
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
    phaseTimings.warmupMs = Date.now() - tWarmup;

    const runVerifiedSlot = async (
      side: CompareSide,
      round: "initial" | "confirm",
      slot: number
    ) => {
      const state = sideState[side];
      phase = `measure:${round}`;
      currentSide = side;
      while (true) {
        globalPassSeq += 1;
        state.totalAttempts += 1;
        const passNumber = globalPassSeq;
        const sideAttempt = state.totalAttempts;
        currentAttempt = sideAttempt;
        const harFileName = `${side}-attempt-${sideAttempt}.har`;
        const harPath = join(outDir, harFileName);
        let recordedHarPath = harFileName;
        const passWarnings: string[] = [];
        const clickToPaintMs: Record<string, number | null> = {};
        let pageCrashed = false;
        let preCpuProbeMs: number | null = null;
        let postCpuProbeMs: number | null = null;

        const cpuProbeBaselineMs = shouldVerifyCpuThrottle
          ? await measureCpuProbeBaseline(browser!, state.baselineOriginUrl)
          : null;

        const context = await browser!.newContext({
          recordHar: { path: harPath, mode: "full", content: "omit" },
        });

        let nodeCollector: Awaited<ReturnType<typeof startNodeMetricsCollector>> | null =
          null;
        let cdp: CDPSession | null = null;
        let networkTracker: ReturnType<typeof installNetworkTracker> | null = null;
        let settleReason: "idle" | "timeout" | null = null;
        let settleMs: number | null = null;
        let ignoredInFlight: Record<string, number> = {};
        let inFlightRequests: string[] = [];

        let passBlockedCount = 0;
        try {
          await installContextRoutes(context, (pattern) => {
            passBlockedCount += 1;
            blockedCounts[side] += 1;
            matchedBlockPatterns.add(pattern);
          });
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
            state.flow,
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

          // Redact HAR immediately after context.close(), before reconciliation, invalid/ move, or upload.
          if (existsSync(harPath)) {
            redactHarFileInPlace(harPath, extraHeaderNames, extraHeaderSecretValues);
          }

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
              `INVALID PASS (${side} slot ${slot}, excluded): ${cpuThrottle.invalidReason}`
            );
            if (existsSync(harPath)) {
              mkdirSync(invalidHarDir, { recursive: true });
              renameSync(harPath, join(invalidHarDir, harFileName));
              recordedHarPath = `invalid/${harFileName}`;
            }
          } else {
            state.validPassCount += 1;
          }

          passResults.push({
            side,
            round,
            slot,
            pass: passNumber,
            attempt: sideAttempt,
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
            documentOrigin: flowMeta.documentOrigin,
            documentTitle: flowMeta.documentTitle,
            documentBytes: flowMeta.documentBytes,
            requestedUrl: flowMeta.requestedUrl,
            finalUrl: flowMeta.finalUrl,
            ignoredUnmatchedCount: nodeMetrics.ignoredUnmatchedCount,
            ignoredUnmatchedBytes: nodeMetrics.ignoredUnmatchedBytes,
            blockedCount: passBlockedCount,
            requestCount: nodeMetrics.requestCount,
            harPath: recordedHarPath,
            cpuThrottle,
            oomSuspected: false,
            error: null,
            warnings: passWarnings,
          });

          if (isValid) {
            return;
          }
          if (state.remainingRetries > 0) {
            state.remainingRetries -= 1;
            state.retryCount += 1;
            continue;
          }
          return;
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

          // Redact HAR immediately after context.close(), before moving to invalid/ or upload.
          if (existsSync(harPath)) {
            redactHarFileInPlace(harPath, extraHeaderNames, extraHeaderSecretValues);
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
            side,
            round,
            slot,
            pass: passNumber,
            attempt: sideAttempt,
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
            documentOrigin: null,
            requestCount: 0,
            harPath: recordedHarPath,
            cpuThrottle: failedCpuThrottle,
            oomSuspected,
            error: errorMsg,
            warnings: passWarnings,
          });

          if (!oomSuspected) {
            throw passError;
          }
          if (state.remainingRetries > 0) {
            state.remainingRetries -= 1;
            state.retryCount += 1;
            continue;
          }
          return;
        }
      }
    };

    const executeSchedule = async (
      pairsToRun: number,
      startPairIndex: number,
      round: "initial" | "confirm"
    ) => {
      const schedule = buildAbbaSchedule(pairsToRun, startPairIndex);
      const slotCounters: Record<CompareSide, number> = {
        base: startPairIndex,
        head: startPairIndex,
      };
      for (const side of schedule) {
        slotCounters[side] += 1;
        await runVerifiedSlot(side, round, slotCounters[side]);
      }
    };

    const warmupTargetHealth = evaluateTargetHealth({
      base: firstHealthBySide.base,
      head: firstHealthBySide.head,
    });
    if (!warmupTargetHealth.unmeasurable) {
      const tPasses = Date.now();
      await executeSchedule(options.pairs, 0, "initial");
      phaseTimings.passesMs = Date.now() - tPasses;
    }

    const buildMetricKeys = () => [
      "lcpMs",
      "fcpMs",
      "tbtMs",
      "longTaskCount",
      "longTaskTotalMs",
      "totalTransferredKb",
      "jsHeapPeakMb",
      ...[...clickLabels].sort().map((label) => `clickToPaintMs.${label}`),
    ];

    const isValidCountedPass = (p: ComparePassRecord) =>
      p.valid && !p.oomSuspected && p.error === null && p.cpuThrottle.cpuThrottleVerified;

    const initialBaseValid = passResults.filter(
      (p) => p.round === "initial" && p.side === "base" && isValidCountedPass(p)
    );
    const initialHeadValid = passResults.filter(
      (p) => p.round === "initial" && p.side === "head" && isValidCountedPass(p)
    );
    const initialBaseInsufficient = initialBaseValid.length < options.pairs;
    const initialHeadInsufficient = initialHeadValid.length < options.pairs;
    const initialAllCpuVerified =
      [...initialBaseValid, ...initialHeadValid].length > 0 &&
      [...initialBaseValid, ...initialHeadValid].every(
        (p) => p.cpuThrottle.cpuThrottleVerified
      );
    const initialAllTransferVerified =
      [...initialBaseValid, ...initialHeadValid].length > 0 &&
      [...initialBaseValid, ...initialHeadValid].every(
        (p) => p.transferVerified !== false
      );

    const firstRoundRows = buildMetricKeys().map((metric) =>
      buildCompareMetricRow({
        metric,
        baseValues: initialBaseValid.map((p) => getPassMetricValue(p, metric)),
        headValues: initialHeadValid.map((p) => getPassMetricValue(p, metric)),
        lossRegime,
        baseInsufficient: initialBaseInsufficient,
        headInsufficient: initialHeadInsufficient,
        allCpuThrottleVerified: initialAllCpuVerified,
        allTransferVerified: initialAllTransferVerified,
      })
    );

    const shouldConfirm =
      !warmupTargetHealth.unmeasurable &&
      lossRegime !== "resilience" &&
      !initialBaseInsufficient &&
      !initialHeadInsufficient &&
      firstRoundRows.some((r) => isActionableVerdict(r.firstRoundVerdict));

    if (shouldConfirm) {
      confirmOnFlagTriggered = true;
      confirmExtraPairsRun = Math.min(
        COMPARE_CONFIRM_EXTRA_PAIRS,
        COMPARE_MAX_CONFIRM_EXTRA_PAIRS
      );
      const tConfirm = Date.now();
      await executeSchedule(confirmExtraPairsRun, options.pairs, "confirm");
      phaseTimings.confirmMs = Date.now() - tConfirm;
    }
  } catch (fatalError) {
    writeErrorArtifact(outDir, "compare-error.json", fatalError, {
      phase,
      side: currentSide,
      attempt: currentAttempt,
      partialPasses: passResults,
      redactText,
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

  const isValidCountedPass = (p: ComparePassRecord) =>
    p.valid && !p.oomSuspected && p.error === null && p.cpuThrottle.cpuThrottleVerified;

  const requiredPairs = options.pairs + confirmExtraPairsRun;
  const initialBaseValid = passResults.filter(
    (p) => p.round === "initial" && p.side === "base" && isValidCountedPass(p)
  );
  const initialHeadValid = passResults.filter(
    (p) => p.round === "initial" && p.side === "head" && isValidCountedPass(p)
  );
  const combinedBaseValid = passResults.filter(
    (p) => p.side === "base" && isValidCountedPass(p)
  );
  const combinedHeadValid = passResults.filter(
    (p) => p.side === "head" && isValidCountedPass(p)
  );

  const initialBaseInsufficient = initialBaseValid.length < options.pairs;
  const initialHeadInsufficient = initialHeadValid.length < options.pairs;
  const combinedBaseInsufficient = combinedBaseValid.length < requiredPairs;
  const combinedHeadInsufficient = combinedHeadValid.length < requiredPairs;

  const initialAllCpuVerified =
    initialBaseValid.length + initialHeadValid.length > 0 &&
    [...initialBaseValid, ...initialHeadValid].every(
      (p) => p.cpuThrottle.cpuThrottleVerified
    );
  const combinedAllCpuVerified =
    combinedBaseValid.length + combinedHeadValid.length > 0 &&
    [...combinedBaseValid, ...combinedHeadValid].every(
      (p) => p.cpuThrottle.cpuThrottleVerified
    );
  const initialAllTransferVerified =
    initialBaseValid.length + initialHeadValid.length > 0 &&
    [...initialBaseValid, ...initialHeadValid].every(
      (p) => p.transferVerified !== false
    );
  const combinedAllTransferVerified =
    combinedBaseValid.length + combinedHeadValid.length > 0 &&
    [...combinedBaseValid, ...combinedHeadValid].every(
      (p) => p.transferVerified !== false
    );

  const metricKeys = [
    "lcpMs",
    "fcpMs",
    "tbtMs",
    "longTaskCount",
    "longTaskTotalMs",
    "totalTransferredKb",
    "jsHeapPeakMb",
    ...[...clickLabels].sort().map((label) => `clickToPaintMs.${label}`),
  ];

  const toSideHealth = (p: ComparePassRecord): SideTargetHealth | null => {
    if (!p.requestedUrl || !p.finalUrl) return null;
    let reqOrigin = p.requestedUrl;
    try {
      reqOrigin = new URL(p.requestedUrl).origin;
    } catch {
      // keep raw
    }
    return {
      requestedUrl: redactQueryParams(p.requestedUrl),
      requestedOrigin: reqOrigin,
      finalUrl: redactQueryParams(p.finalUrl),
      finalOrigin: p.documentOrigin ?? redactQueryParams(p.finalUrl),
      status: p.documentStatus ?? null,
      title: p.documentTitle ?? "",
      documentBytes: p.documentBytes ?? null,
    };
  };

  const collectSideHealths = (side: CompareSide): SideTargetHealth[] => {
    const counted = passResults
      .filter((p) => p.side === side && isValidCountedPass(p))
      .map(toSideHealth)
      .filter((h): h is SideTargetHealth => h !== null);
    if (counted.length > 0) return counted;
    const anyPass = passResults
      .filter((p) => p.side === side)
      .map(toSideHealth)
      .filter((h): h is SideTargetHealth => h !== null);
    if (anyPass.length > 0) return anyPass;
    const warmup = firstHealthBySide[side];
    if (!warmup) return [];
    return [
      {
        ...warmup,
        requestedUrl: redactQueryParams(warmup.requestedUrl),
        finalUrl: redactQueryParams(warmup.finalUrl),
      },
    ];
  };

  const rawTargetHealth = evaluateTargetHealthAcrossPasses({
    basePasses: collectSideHealths("base"),
    headPasses: collectSideHealths("head"),
  });
  // SEC-02: only persist document titles in compare.json when VITALTEST_SHOW_TITLES=true.
  const targetHealth = showTitles
    ? rawTargetHealth
    : {
        ...rawTargetHealth,
        base: rawTargetHealth.base ? { ...rawTargetHealth.base, title: "" } : null,
        head: rawTargetHealth.head ? { ...rawTargetHealth.head, title: "" } : null,
      };

  const metrics = metricKeys.map((metric) => {
    const row = buildCompareMetricRow({
      metric,
      baseValues: initialBaseValid.map((p) => getPassMetricValue(p, metric)),
      headValues: initialHeadValid.map((p) => getPassMetricValue(p, metric)),
      lossRegime,
      baseInsufficient: initialBaseInsufficient,
      headInsufficient: initialHeadInsufficient,
      allCpuThrottleVerified: initialAllCpuVerified,
      allTransferVerified: initialAllTransferVerified,
      combinedBaseValues: confirmOnFlagTriggered
        ? combinedBaseValid.map((p) => getPassMetricValue(p, metric))
        : undefined,
      combinedHeadValues: confirmOnFlagTriggered
        ? combinedHeadValid.map((p) => getPassMetricValue(p, metric))
        : undefined,
      combinedAllCpuThrottleVerified: confirmOnFlagTriggered
        ? combinedAllCpuVerified
        : undefined,
      combinedAllTransferVerified: confirmOnFlagTriggered
        ? combinedAllTransferVerified
        : undefined,
      combinedBaseInsufficient: confirmOnFlagTriggered
        ? combinedBaseInsufficient
        : undefined,
      combinedHeadInsufficient: confirmOnFlagTriggered
        ? combinedHeadInsufficient
        : undefined,
    });
    if (targetHealth.unmeasurable && row.tier !== "informational") {
      return {
        ...row,
        firstRoundVerdict: "NO_VERDICT" as const,
        finalVerdict: "NO_VERDICT" as const,
        reason: `Target UNMEASURABLE: ${targetHealth.reasons[0] ?? "health guard failed"}`,
      };
    }
    return row;
  });

  const overallVerdict = computeOverallVerdict({
    lossRegime,
    baseInsufficient: combinedBaseInsufficient,
    headInsufficient: combinedHeadInsufficient,
    targetUnmeasurable: targetHealth.unmeasurable,
    metrics,
  });

  const inconclusiveReason =
    overallVerdict === "INCONCLUSIVE"
      ? `Insufficient valid passes: base=${combinedBaseValid.length}/${requiredPairs}, head=${combinedHeadValid.length}/${requiredPairs} (max retries per side: ${MAX_CPU_THROTTLE_RETRIES}).`
      : null;

  const warnings: string[] = [];
  if (targetHealth.unmeasurable) {
    for (const r of targetHealth.reasons) {
      warnings.push(`UNMEASURABLE: ${r}`);
    }
  }
  warnings.push(...targetHealth.warnings);
  if (inconclusiveReason) {
    warnings.push(`INCONCLUSIVE: ${inconclusiveReason}`);
  }
  if (lossRegime === "resilience") {
    warnings.push(
      `Resilience-only preset (packetLossPct=${preset.network.packetLossPct}% > ${COMPARE_LOW_LOSS_MAX_PCT}%): no regression verdicts emitted; inspect per-side min/median/max.`
    );
  } else if (lossRegime === "low") {
    warnings.push(
      `Low-loss preset (packetLossPct=${preset.network.packetLossPct}%): loss adds variance; rely on confirm-on-flag.`
    );
  }
  const summarizeLcpSide = (passes: ComparePassRecord[]) => {
    const pick = (fn: (p: ComparePassRecord) => number | null | undefined) =>
      computeMedian(
        passes
          .map(fn)
          .filter((v): v is number => v !== null && v !== undefined && Number.isFinite(v))
      );
    const changes = countLcpIdentityChanges(passes.map((p) => p.lcpDiagnostics));
    return {
      ttfbMs: pick((p) => p.lcpDiagnostics?.subParts?.ttfbMs),
      resourceLoadDelayMs: pick(
        (p) => p.lcpDiagnostics?.subParts?.resourceLoadDelayMs
      ),
      requestQueueMs: pick(
        (p) => p.lcpDiagnostics?.subParts?.requestQueueMs
      ),
      resourceLoadDurationMs: pick(
        (p) => p.lcpDiagnostics?.subParts?.resourceLoadDurationMs
      ),
      elementRenderDelayMs: pick(
        (p) => p.lcpDiagnostics?.subParts?.elementRenderDelayMs
      ),
      distinctElements: changes.distinctCount,
      changedPasses: changes.changedPasses,
      identities: changes.identities,
    };
  };

  const lcpDiagnosticsSummary = {
    base: summarizeLcpSide(combinedBaseValid),
    head: summarizeLcpSide(combinedHeadValid),
  };

  if (lcpDiagnosticsSummary.base.changedPasses > 0) {
    warnings.push(
      `LCP element identity changed across base passes (${lcpDiagnosticsSummary.base.distinctElements} distinct, ${lcpDiagnosticsSummary.base.changedPasses} differed): ${lcpDiagnosticsSummary.base.identities.join(" | ")}`
    );
  }
  if (lcpDiagnosticsSummary.head.changedPasses > 0) {
    warnings.push(
      `LCP element identity changed across head passes (${lcpDiagnosticsSummary.head.distinctElements} distinct, ${lcpDiagnosticsSummary.head.changedPasses} differed): ${lcpDiagnosticsSummary.head.identities.join(" | ")}`
    );
  }
  if (sideState.base.retryCount > 0 || sideState.head.retryCount > 0) {
    warnings.push(
      `Replaced invalid passes due to CPU throttle verification/crash (base retries=${sideState.base.retryCount}, head retries=${sideState.head.retryCount}).`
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
  for (const pass of passResults) {
    for (const w of pass.warnings) {
      warnings.push(`${pass.side} attempt ${pass.attempt} (${pass.round}): ${w}`);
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

  const baseValidWithHar = combinedBaseValid.filter((p) => p.harPath);
  const headValidWithHar = combinedHeadValid.filter((p) => p.harPath);
  const resourceDiff = computeResourceDiffFromHarFiles({
    baseHarPaths: baseValidWithHar.map((p) => join(outDir, p.harPath!)),
    headHarPaths: headValidWithHar.map((p) => join(outDir, p.harPath!)),
    baseDocumentOrigins: baseValidWithHar.map((p) => {
      if (p.documentOrigin) return p.documentOrigin;
      try {
        return baseFirstGotoUrl ? new URL(baseFirstGotoUrl).origin : null;
      } catch {
        return null;
      }
    }),
    headDocumentOrigins: headValidWithHar.map((p) => {
      if (p.documentOrigin) return p.documentOrigin;
      try {
        return headFirstGotoUrl ? new URL(headFirstGotoUrl).origin : null;
      } catch {
        return null;
      }
    }),
    isBlockedUrl,
  });

  const blockedRequests = {
    patterns: resolvedBlockPatterns,
    defaultsEnabled: blockDefaults,
    baseCount: blockedCounts.base,
    headCount: blockedCounts.head,
    totalCount: blockedCounts.base + blockedCounts.head,
    matchedPatterns: [...matchedBlockPatterns].sort(),
  };

  const context = buildCompareContext({
    baseUrl: baseFirstGotoUrl,
    headUrl: headFirstGotoUrl,
    baseRef: options.baseRef,
    headRef: options.headRef,
    flowName: options.headFlow.name || options.baseFlow.name,
    runUrl: options.runUrl,
  });

  const redactComparePayload = (value: unknown): unknown => {
    if (typeof value === "string") return redactText(value);
    if (Array.isArray(value)) return value.map(redactComparePayload);
    if (value && typeof value === "object") {
      const copy: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        copy[k] = redactComparePayload(v);
      }
      return copy;
    }
    return value;
  };

  if (context) {
    if (context.baseUrl) context.baseUrl = redactQueryParams(context.baseUrl);
    if (context.headUrl) context.headUrl = redactQueryParams(context.headUrl);
    if (context.runUrl) context.runUrl = redactQueryParams(context.runUrl);
    if (context.flowName?.startsWith("url:")) {
      context.flowName = `url:${redactQueryParams(context.flowName.slice(4))}`;
    }
  }
  const safeWarnings = warnings.map(redactText);
  const safePasses = passResults.map((p) => ({
    ...p,
    documentTitle: showTitles ? p.documentTitle : null,
    warnings: p.warnings.map(redactText),
    invalidReason: p.invalidReason === null ? null : redactText(p.invalidReason),
    error: p.error === null ? null : redactText(p.error),
    inFlightRequests: p.inFlightRequests?.map((u) => redactText(redactQueryParams(u))),
  }));

  const candidate: CompareResult = redactComparePayload({
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    ...(context ? { context } : {}),
    lossRegime,
    confirmOnFlagTriggered,
    confirmExtraPairsRun,
    overallVerdict,
    inconclusiveReason,
    targetHealth,
    blockedRequests,
    ruleParameters: {
      metrics: METRIC_RULES,
      clickDefault: CLICK_METRIC_RULE,
      confirmExtraPairs: COMPARE_CONFIRM_EXTRA_PAIRS,
      maxConfirmExtraPairs: COMPARE_MAX_CONFIRM_EXTRA_PAIRS,
      separationAlpha: COMPARE_SEPARATION_ALPHA,
      lowLossMaxPct: COMPARE_LOW_LOSS_MAX_PCT,
      maxCpuThrottleRetriesPerSide: MAX_CPU_THROTTLE_RETRIES,
    },
    base: {
      flowName: options.baseFlow.name,
      stepCount: options.baseFlow.steps.length,
      requiredPairs,
      validPassCount: combinedBaseValid.length,
      totalAttempts: sideState.base.totalAttempts,
      cpuThrottleRetryCount: sideState.base.retryCount,
      insufficientValidPasses: combinedBaseInsufficient,
      allCpuThrottleVerified:
        combinedBaseValid.length > 0 &&
        combinedBaseValid.every((p) => p.cpuThrottle.cpuThrottleVerified),
    },
    head: {
      flowName: options.headFlow.name,
      stepCount: options.headFlow.steps.length,
      requiredPairs,
      validPassCount: combinedHeadValid.length,
      totalAttempts: sideState.head.totalAttempts,
      cpuThrottleRetryCount: sideState.head.retryCount,
      insufficientValidPasses: combinedHeadInsufficient,
      allCpuThrottleVerified:
        combinedHeadValid.length > 0 &&
        combinedHeadValid.every((p) => p.cpuThrottle.cpuThrottleVerified),
    },
    environment,
    metrics,
    lcpDiagnostics: lcpDiagnosticsSummary,
    resourceDiff,
    phaseTimings,
    passes: safePasses,
    warnings: safeWarnings,
  }) as CompareResult;

  const validated = CompareResultSchema.parse(candidate);
  writeFileSync(
    join(outDir, "compare.json"),
    `${JSON.stringify(validated, null, 2)}\n`,
    "utf8"
  );
  writeFileSync(
    join(outDir, "compare.md"),
    redactText(formatCompareMarkdown(validated)),
    "utf8"
  );

  return validated;
}
