import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPreset } from "@vitaltest/presets";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  collectInPageMetrics,
  installInPageCollector,
} from "./collect/inPage.js";
import { ResultsSchema } from "./results.schema.js";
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

  it("shows heavier fixture has worse LCP and TBT under tier3-patchy-4g", async () => {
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
      presetName: "tier3-patchy-4g",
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
      presetName: "tier3-patchy-4g",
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
    const preset = loadPreset("tier3-patchy-4g");
    const browser = await chromium.launch({ headless: true });

    const measureOnce = async (mode: "none" | "cdp") => {
      const context = await browser.newContext();
      await installInPageCollector(context);
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await applyCdpShaping(cdp, preset, mode);
      await page.goto(`${baseUrl}/?cpu=work`, { waitUntil: "load" });
      await page.waitForFunction(
        () =>
          typeof (window as unknown as { __vitaltestWorkDurationMs?: unknown })
            .__vitaltestWorkDurationMs === "number",
        undefined,
        { timeout: 15_000 }
      );
      await page.waitForLoadState("networkidle");
      const workDurationMs = await page.evaluate(
        () =>
          (window as unknown as { __vitaltestWorkDurationMs: number })
            .__vitaltestWorkDurationMs
      );
      // Still record TBT via the real collector, but do not assert on it (noisy under CDP throttling).
      const inPage = await collectInPageMetrics(page);
      await cdp.detach();
      await context.close();
      return { workDurationMs, tbtMs: inPage.tbtMs };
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
