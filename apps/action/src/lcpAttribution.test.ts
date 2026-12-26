import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  computeLcpAttribution,
  formatLcpAttributionMarkdown,
} from "./lcpAttribution.js";
import type { CompareResultInput } from "./render.js";

function loadFixture(name: string): CompareResultInput {
  return JSON.parse(
    readFileSync(resolve(import.meta.dirname, "../fixtures", name), "utf8")
  ) as CompareResultInput;
}

describe("lcpAttribution (hand-computed PR #1 numbers)", () => {
  it("identifies Resource load duration as the largest contributor on PR #1 and never uses 'cause'", () => {
    const fx = loadFixture("regression-payload.json");
    const lcp = fx.metrics.find((m) => m.metric === "lcpMs")!;
    // PR #1 sums: base = 313.8+21.5+164.3+543.8+8.6 = 1052.0; head = 312.6+24.4+161.8+1122.4+11.9 = 1633.1
    lcp.baseMedian = 1052.0;
    lcp.headMedian = 1633.1;
    lcp.deltaAbs = 581.1;
    lcp.deltaPct = 55.24;
    lcp.finalVerdict = "REGRESSION";
    fx.lcpDiagnostics = {
      base: {
        ttfbMs: 313.8,
        resourceLoadDelayMs: 21.5,
        requestQueueMs: 164.3,
        resourceLoadDurationMs: 543.8,
        elementRenderDelayMs: 8.6,
        distinctElements: 1,
        changedPasses: 0,
        identities: ["IMG#hero-img (http://base:8080/hero.bmp)"],
      },
      head: {
        ttfbMs: 312.6,
        resourceLoadDelayMs: 24.4,
        requestQueueMs: 161.8,
        resourceLoadDurationMs: 1122.4,
        elementRenderDelayMs: 11.9,
        distinctElements: 1,
        changedPasses: 0,
        identities: ["IMG#extra-banner (http://head:8080/extra-banner.bmp)"],
      },
    };

    const res = computeLcpAttribution(fx)!;
    expect(res).not.toBeNull();
    expect(res.largest.label).toBe("Resource load duration");
    expect(res.largest.deltaMs).toBe(578.6);
    expect(res.parts.map((p) => [p.label, p.deltaMs])).toEqual([
      ["Resource load duration", 578.6],
      ["Element render delay", 3.3],
      ["Resource load delay", 2.9],
      ["Request queue", -2.5],
      ["TTFB", -1.2],
    ]);
    expect(res.sumOfPartDeltasMs).toBe(581.1);
    expect(res.partsDoNotAddUp).toBe(false);
    expect(res.elementChangeLine).toBe(
      "LCP element changed: IMG `/hero.bmp` → IMG `/extra-banner.bmp`."
    );

    const md = formatLcpAttributionMarkdown(fx);
    expect(md).toContain("### Where the LCP change comes from");
    expect(md).toContain("the largest contributor");
    expect(md).not.toMatch(/\bcause\b/i);
    expect(md).not.toContain("http://base:8080");
    expect(md).not.toContain("http://head:8080");
  });

  it("flags when median part deltas do not add up to LCP delta (>20% or >50 ms)", () => {
    const fx = loadFixture("regression-payload.json");
    const lcp = fx.metrics.find((m) => m.metric === "lcpMs")!;
    lcp.deltaAbs = 200;
    fx.lcpDiagnostics = {
      base: {
        ttfbMs: 100,
        resourceLoadDelayMs: 10,
        requestQueueMs: 10,
        resourceLoadDurationMs: 100,
        elementRenderDelayMs: 10,
        distinctElements: 1,
        changedPasses: 0,
        identities: ["IMG#hero (http://base:8080/hero.bmp)"],
      },
      head: {
        ttfbMs: 100,
        resourceLoadDelayMs: 10,
        requestQueueMs: 10,
        resourceLoadDurationMs: 400,
        elementRenderDelayMs: 10,
        distinctElements: 1,
        changedPasses: 0,
        identities: ["H1#title"],
      },
    };
    const res = computeLcpAttribution(fx)!;
    expect(res.sumOfPartDeltasMs).toBe(300);
    expect(res.partsDoNotAddUp).toBe(true);
    expect(res.elementChangeLine).toBe(
      "LCP element changed: IMG `/hero.bmp` → H1 (now text)."
    );
    expect(formatLcpAttributionMarkdown(fx)).toContain(
      "the parts do not fully add up (medians)"
    );
  });

  it("is not shown when LCP is not flagged", () => {
    const fx = loadFixture("unchanged.json");
    fx.lcpDiagnostics = {
      base: {
        ttfbMs: 100,
        resourceLoadDelayMs: 10,
        requestQueueMs: 10,
        resourceLoadDurationMs: 100,
        elementRenderDelayMs: 10,
        distinctElements: 1,
        changedPasses: 0,
        identities: ["IMG#hero (http://base:8080/hero.bmp)"],
      },
      head: {
        ttfbMs: 105,
        resourceLoadDelayMs: 10,
        requestQueueMs: 10,
        resourceLoadDurationMs: 105,
        elementRenderDelayMs: 10,
        distinctElements: 1,
        changedPasses: 0,
        identities: ["IMG#hero (http://head:8080/hero.bmp)"],
      },
    };
    expect(computeLcpAttribution(fx)).toBeNull();
    expect(formatLcpAttributionMarkdown(fx)).toBe("");
  });
});
