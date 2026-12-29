import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPreset } from "@vitaltest/presets";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  reconcileTransfer,
  startNodeMetricsCollector,
} from "./collect/nodeMetrics.js";
import {
  collectInPageMetrics,
  installInPageCollector,
} from "./collect/inPage.js";
import { ResultsSchema } from "./results.schema.js";
import { installNetworkTracker } from "./networkQuiet.js";
import { runVitaltest } from "./run.js";
import { applyCdpShaping } from "./shaping/cdp.js";

const RUN_BROWSER = process.env.RUN_BROWSER_TESTS === "1";
const RUN_CPU_THROTTLE = process.env.RUN_CPU_THROTTLE_TESTS === "1";

describe.skipIf(!RUN_BROWSER)("browser smoke test (RUN_BROWSER_TESTS=1)", () => {
  let baseUrl = "";
  let closeServer: () => Promise<void> = async () => {};
  let tempRoot = "";

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "vitaltest-smoke-"));
    const mod = await import("../../../fixtures/site/server.mjs");
    const server = mod.createFixtureServer({ delayMs: 100 });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
    closeServer = () =>
      new Promise<void>((resolve, reject) => {
        server.close((err?: Error) => (err ? reject(err) : resolve()));
      });
  });

  afterAll(async () => {
    await closeServer();
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("shows heavier fixture has worse LCP and TBT under india-4g-p20", async () => {
    const light = await runVitaltest({
      flow: {
        name: "smoke-light",
        steps: [
          { type: "goto", url: `${baseUrl}/?weight=light` },
          { type: "fill", selector: "#search", value: "shoes" },
          { type: "click", selector: "#search-btn", measure: "search" },
          { type: "click", selector: ".add-to-cart", measure: "add-to-cart" },
        ],
      },
      presetName: "india-4g-p20",
      passes: 1,
      outDir: join(tempRoot, "light"),
      shaping: "auto",
    });

    const heavy = await runVitaltest({
      flow: {
        name: "smoke-heavy",
        steps: [
          { type: "goto", url: `${baseUrl}/?weight=heavy` },
          { type: "fill", selector: "#search", value: "shoes" },
          { type: "click", selector: "#search-btn", measure: "search" },
          { type: "click", selector: ".add-to-cart", measure: "add-to-cart" },
        ],
      },
      presetName: "india-4g-p20",
      passes: 1,
      outDir: join(tempRoot, "heavy"),
      shaping: "auto",
    });

    expect(() => ResultsSchema.parse(light)).not.toThrow();
    expect(() => ResultsSchema.parse(heavy)).not.toThrow();
    expect(heavy.environment.shapingMethod).toBe("cdp-emulation");
    expect(light.metrics.lcpMs.median).not.toBeNull();
    expect(heavy.metrics.lcpMs.median).not.toBeNull();
    expect(heavy.metrics.lcpMs.median!).toBeGreaterThan(light.metrics.lcpMs.median!);
    expect(heavy.metrics.tbtMs.median!).toBeGreaterThan(light.metrics.tbtMs.median!);
  }, 90_000);

  it("waitForNetworkQuiet ignores blob Worker and SSE, waits for 2s delayed fetch", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      // 1. Blob worker: should settle quickly (note: on this plain synthetic Worker Chromium
      // emits requestfinished immediately, so ignoredInFlight.blob may be absent; forever-in-flight
      // blob behavior is asserted in networkQuiet.test.ts).
      {
        const context = await browser.newContext();
        const page = await context.newPage();
        const tracker = installNetworkTracker(page);
        await page.goto(`${baseUrl}/test/blob-worker`, { waitUntil: "load" });
        await page.waitForFunction(
          () => (window as unknown as { __blobWorkerReady?: boolean }).__blobWorkerReady === true
        );
        const res = await tracker.waitForNetworkQuiet({ quietMs: 500, timeoutMs: 5000 });
        tracker.detach();
        await context.close();
        expect(res.reason).toBe("idle");
        expect(res.settleMs).toBeLessThan(2000);
      }

      // 2. SSE endpoint: should settle quickly with ignoredInFlight.eventsource === 1
      {
        const context = await browser.newContext();
        const page = await context.newPage();
        const tracker = installNetworkTracker(page);
        await page.goto(`${baseUrl}/test/sse`, { waitUntil: "load" });
        await page.waitForFunction(
          () => (window as unknown as { __sseConnected?: boolean }).__sseConnected === true
        );
        const res = await tracker.waitForNetworkQuiet({ quietMs: 500, timeoutMs: 5000 });
        tracker.detach();
        await context.close();
        expect(res.reason).toBe("idle");
        expect(res.settleMs).toBeLessThan(2000);
        expect(res.ignoredInFlight.eventsource).toBeGreaterThanOrEqual(1);
      }

      // 3. Delayed 2s fetch: settleMs must be >= 2000
      {
        const context = await browser.newContext();
        const page = await context.newPage();
        const tracker = installNetworkTracker(page);
        await page.goto(`${baseUrl}/test/delayed-fetch`, { waitUntil: "load" });
        const res = await tracker.waitForNetworkQuiet({ quietMs: 500, timeoutMs: 10_000 });
        tracker.detach();
        await context.close();
        expect(res.reason).toBe("idle");
        expect(res.settleMs).toBeGreaterThanOrEqual(2000);
      }
    } finally {
      await browser.close();
    }
  }, 45_000);

  it("reconciles CDP and HAR identically for cross-origin iframe and srcdoc iframe (Issue #3 repro)", async () => {
    const payload = "console.log(1);\n".repeat(700); // ~11.2 KB script body
    const srcdocHtml = "<!doctype html><html><body>" + "x".repeat(11_120) + "</body></html>";

    const srvB = createServer((req, res) => {
      if (req.url === "/frame.html") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end('<!doctype html><html><body>frame<script src="/frame.js"></script></body></html>');
      } else if (req.url === "/frame.js") {
        res.writeHead(200, { "content-type": "application/javascript" });
        res.end(payload);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((r) => srvB.listen(0, "127.0.0.1", r));
    const portB = (srvB.address() as AddressInfo).port;

    const srvA = createServer((req, res) => {
      if (req.url === "/cross-origin") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><html><body>main<iframe src="http://localhost:${portB}/frame.html"></iframe></body></html>`);
      } else if (req.url === "/base-with-srcdoc") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end('<!doctype html><html><body>main<script src="/inject-srcdoc.js" async></script></body></html>');
      } else if (req.url === "/inject-srcdoc.js") {
        res.writeHead(200, { "content-type": "application/javascript" });
        res.end(`(function(){var f=document.createElement("iframe");f.srcdoc=${JSON.stringify(srcdocHtml)};document.body.appendChild(f);})();`);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((r) => srvA.listen(0, "127.0.0.1", r));
    const portA = (srvA.address() as AddressInfo).port;

    const browser = await chromium.launch({ headless: true });
    try {
      // 1. Cross-origin iframe served from second origin
      {
        const harPath = join(tempRoot, "repro-cross-origin.har");
        const ctx = await browser.newContext({
          recordHar: { path: harPath, mode: "full", content: "omit" },
        });
        const page = await ctx.newPage();
        const tracker = installNetworkTracker(page);
        const cdp = await ctx.newCDPSession(page);
        const collector = await startNodeMetricsCollector(cdp, 100);
        await page.goto(`http://127.0.0.1:${portA}/cross-origin`, { waitUntil: "load" });
        await tracker.waitForNetworkQuiet({ quietMs: 300, timeoutMs: 5000 });
        const nm = await collector.stop();
        tracker.detach();
        await cdp.detach();
        await ctx.close();
        const recon = reconcileTransfer(nm.totalTransferredKb, harPath);
        expect(recon.status).toBe("OK");
        expect(recon.diffPct).toBe(0);
        expect(nm.requestCount).toBe(3);
      }

      // 2. Base-only inline srcdoc iframe (Issue #3 mechanism)
      {
        const harPath = join(tempRoot, "repro-srcdoc.har");
        const ctx = await browser.newContext({
          recordHar: { path: harPath, mode: "full", content: "omit" },
        });
        const page = await ctx.newPage();
        const tracker = installNetworkTracker(page);
        const cdp = await ctx.newCDPSession(page);
        const collector = await startNodeMetricsCollector(cdp, 100);
        await page.goto(`http://127.0.0.1:${portA}/base-with-srcdoc`, { waitUntil: "load" });
        await tracker.waitForNetworkQuiet({ quietMs: 300, timeoutMs: 5000 });
        await page.waitForTimeout(150);
        const nm = await collector.stop();
        tracker.detach();
        await cdp.detach();
        await ctx.close();
        const recon = reconcileTransfer(nm.totalTransferredKb, harPath);
        expect(recon.status).toBe("OK");
        expect(recon.diffPct).toBe(0);
        expect(nm.requestCount).toBe(2);
        expect(nm.ignoredUnmatchedCount).toBeGreaterThanOrEqual(1);
        expect(nm.ignoredUnmatchedBytes).toBeGreaterThan(10_000);
      }
    } finally {
      await browser.close();
      await new Promise<void>((r) => srvA.close(() => r()));
      await new Promise<void>((r) => srvB.close(() => r()));
    }
  }, 45_000);
});

describe.skipIf(!RUN_CPU_THROTTLE)("strict CPU throttle test (RUN_CPU_THROTTLE_TESTS=1)", () => {
  let baseUrl = "";
  let closeServer: () => Promise<void> = async () => {};

  beforeAll(async () => {
    const mod = await import("../../../fixtures/site/server.mjs");
    const server = mod.createFixtureServer({ delayMs: 100 });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
    closeServer = () =>
      new Promise<void>((resolve, reject) => {
        server.close((err?: Error) => (err ? reject(err) : resolve()));
      });
  });

  afterAll(async () => {
    await closeServer();
  });

  it("scales fixed-work ?cpu=work wall-clock duration by at least 2.5x under 4x CPU throttling", async () => {
    const preset = loadPreset("india-4g-p20");
    const browser = await chromium.launch({ headless: true });

    const measureOnce = async (mode: "none" | "cdp") => {
      const context = await browser.newContext();
      await installInPageCollector(context);
      const page = await context.newPage();
      const tracker = installNetworkTracker(page);
      const cdp = await context.newCDPSession(page);
      await applyCdpShaping(cdp, preset, mode);
      try {
        await page.goto(`${baseUrl}/?cpu=work`, { waitUntil: "load" });
        await page.waitForFunction(
          () =>
            typeof (window as unknown as { __vitaltestWorkDurationMs?: unknown })
              .__vitaltestWorkDurationMs === "number",
          undefined,
          { timeout: 15_000 }
        );
        await tracker.waitForNetworkQuiet();
        const workDurationMs = await page.evaluate(
          () =>
            (window as unknown as { __vitaltestWorkDurationMs: number })
              .__vitaltestWorkDurationMs
        );
        // Still record TBT via the real collector, but do not assert on it (noisy under CDP throttling).
        const inPage = await collectInPageMetrics(page);
        return { workDurationMs, tbtMs: inPage.tbtMs };
      } finally {
        tracker.detach();
        await cdp.detach();
        await context.close();
      }
    };

    const median = (vals: number[]) => {
      const sorted = [...vals].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)]!;
    };

    try {
      // Warmup pass so V8/JIT startup does not skew the unthrottled baseline.
      await measureOnce("none");

      // Match VitalTest's 3-pass median approach: single-pass CDP CPU throttling
      // occasionally lands between throttling quanta and finishes near 1x on short tasks.
      const unthrottledSamples = [];
      const throttledSamples = [];
      for (let i = 0; i < 3; i += 1) {
        unthrottledSamples.push(await measureOnce("none"));
        throttledSamples.push(await measureOnce("cdp"));
      }

      const unthrottledMedianMs = median(
        unthrottledSamples.map((s) => s.workDurationMs)
      );
      const throttledMedianMs = median(
        throttledSamples.map((s) => s.workDurationMs)
      );
      const ratio = throttledMedianMs / unthrottledMedianMs;

      console.log(
        `[cpu=work] unthrottled=${JSON.stringify(unthrottledSamples.map((s) => +s.workDurationMs.toFixed(1)))} (med=${unthrottledMedianMs.toFixed(1)}ms, tbt=${JSON.stringify(unthrottledSamples.map((s) => s.tbtMs))}), throttled=${JSON.stringify(throttledSamples.map((s) => +s.workDurationMs.toFixed(1)))} (med=${throttledMedianMs.toFixed(1)}ms, tbt=${JSON.stringify(throttledSamples.map((s) => s.tbtMs))}), ratio=${ratio.toFixed(2)}x`
      );

      expect(unthrottledMedianMs).toBeGreaterThan(0);
      expect(ratio).toBeGreaterThanOrEqual(2.5);
    } finally {
      await browser.close();
    }
  }, 90_000);
});
