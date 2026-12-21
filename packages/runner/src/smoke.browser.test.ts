import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ResultsSchema } from "./results.schema.js";
import { runVitaltest } from "./run.js";

const RUN_BROWSER = process.env.RUN_BROWSER_TESTS === "1";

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

  it("scales fixed-work ?cpu=work TBT by at least 2.5x under 4x CPU throttling", async () => {
    const unthrottled = await runVitaltest({
      flow: {
        name: "cpu-work-none",
        steps: [{ type: "goto", url: `${baseUrl}/?cpu=work` }],
      },
      presetName: "tier3-patchy-4g",
      passes: 1,
      warmupPasses: 1,
      outDir: join(tempRoot, "cpu-work-none"),
      shaping: "none",
    });

    const throttled = await runVitaltest({
      flow: {
        name: "cpu-work-cdp4x",
        steps: [{ type: "goto", url: `${baseUrl}/?cpu=work` }],
      },
      presetName: "tier3-patchy-4g",
      passes: 1,
      warmupPasses: 1,
      outDir: join(tempRoot, "cpu-work-cdp4x"),
      shaping: "cdp",
    });

    expect(() => ResultsSchema.parse(unthrottled)).not.toThrow();
    expect(() => ResultsSchema.parse(throttled)).not.toThrow();
    expect(unthrottled.metrics.tbtMs.median).not.toBeNull();
    expect(throttled.metrics.tbtMs.median).not.toBeNull();
    expect(unthrottled.metrics.tbtMs.median!).toBeGreaterThan(0);
    expect(throttled.metrics.tbtMs.median!).toBeGreaterThanOrEqual(
      unthrottled.metrics.tbtMs.median! * 2.5
    );
  }, 90_000);
});
