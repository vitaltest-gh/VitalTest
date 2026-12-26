import { describe, expect, it } from "vitest";
import {
  computeLcpBreakdown,
  countLcpIdentityChanges,
} from "./lcpBreakdown.js";

describe("computeLcpBreakdown (hand-computed 5-part breakdown)", () => {
  it("computes all 5 sub-parts and preserves raw resourceTiming for an image/resource LCP", () => {
    const res = computeLcpBreakdown({
      lcpMs: 1000,
      element: {
        tag: "IMG",
        id: "hero-img",
        url: "https://example.com/hero.jpg",
        size: 76800,
      },
      navResponseStartMs: 120,
      resourceTiming: {
        startTime: 160,
        requestStart: 200,
        responseEnd: 850,
      },
    });
    expect(res.subParts).toEqual({
      ttfbMs: 120,
      resourceLoadDelayMs: 40, // 160 - 120
      requestQueueMs: 40, // 200 - 160
      resourceLoadDurationMs: 650, // 850 - 200
      elementRenderDelayMs: 150, // 1000 - 850
    });
    expect(res.resourceTiming).toEqual({
      startTime: 160,
      requestStart: 200,
      responseEnd: 850,
    });
  });

  it("exposes demoblaze-like HTTP/2 queueing separately so all 5 parts sum to LCP", () => {
    // Modeled on demoblaze pass 1: nav TTFB 413 ms, img queued 333 ms between startTime (423)
    // and requestStart (756), response finished at 833, LCP painted at 860.
    const res = computeLcpBreakdown({
      lcpMs: 860,
      element: {
        tag: "IMG",
        id: null,
        url: "https://www.demoblaze.com/Samsung1.jpg",
        size: 239022,
      },
      navResponseStartMs: 413,
      resourceTiming: {
        startTime: 423,
        requestStart: 756,
        responseEnd: 833,
      },
    });
    expect(res.subParts).toEqual({
      ttfbMs: 413,
      resourceLoadDelayMs: 10, // 423 - 413
      requestQueueMs: 333, // 756 - 423
      resourceLoadDurationMs: 77, // 833 - 756
      elementRenderDelayMs: 27, // 860 - 833
    });
    const sp = res.subParts!;
    expect(
      sp.ttfbMs! +
        sp.resourceLoadDelayMs! +
        sp.requestQueueMs! +
        sp.resourceLoadDurationMs! +
        sp.elementRenderDelayMs!
    ).toBe(860);
    // web-vitals resourceLoadDelay = delay + queue = 343 ms
    expect(sp.resourceLoadDelayMs! + sp.requestQueueMs!).toBe(343);
  });

  it("falls back to startTime when requestStart is 0 (no Timing-Allow-Origin)", () => {
    const res = computeLcpBreakdown({
      lcpMs: 900,
      element: {
        tag: "IMG",
        id: "cdn",
        url: "https://cdn.other.example/hero.webp",
        size: 50000,
      },
      navResponseStartMs: 200,
      resourceTiming: {
        startTime: 250,
        requestStart: 0,
        responseEnd: 800,
      },
    });
    expect(res.subParts).toEqual({
      ttfbMs: 200,
      resourceLoadDelayMs: 50,
      requestQueueMs: 0,
      resourceLoadDurationMs: 550, // 800 - 250 fallback
      elementRenderDelayMs: 100,
    });
    expect(res.resourceTiming).toEqual({
      startTime: 250,
      requestStart: 0,
      responseEnd: 800,
    });
  });

  it("computes only ttfb and elementRenderDelay for text LCP", () => {
    const res = computeLcpBreakdown({
      lcpMs: 640,
      element: { tag: "H1", id: "title", url: null, size: 18000 },
      navResponseStartMs: 140,
      resourceTiming: null,
    });
    expect(res.subParts).toEqual({
      ttfbMs: 140,
      resourceLoadDelayMs: null,
      requestQueueMs: null,
      resourceLoadDurationMs: null,
      elementRenderDelayMs: 500,
    });
    expect(res.resourceTiming).toBeNull();
  });

  it("returns null subParts when lcpMs is missing and clamps negative clock skew to 0", () => {
    expect(
      computeLcpBreakdown({
        lcpMs: null,
        element: null,
        navResponseStartMs: 100,
        resourceTiming: null,
      }).subParts
    ).toBeNull();

    expect(
      computeLcpBreakdown({
        lcpMs: 400,
        element: {
          tag: "IMG",
          id: null,
          url: "https://example.com/pre.jpg",
          size: 1000,
        },
        navResponseStartMs: 200,
        resourceTiming: { startTime: 170, requestStart: 180, responseEnd: 410 },
      }).subParts
    ).toEqual({
      ttfbMs: 200,
      resourceLoadDelayMs: 0, // 170 - 200 clamped
      requestQueueMs: 10, // 180 - 170
      resourceLoadDurationMs: 230, // 410 - 180
      elementRenderDelayMs: 0, // 400 - 410 clamped
    });
  });
});

describe("countLcpIdentityChanges", () => {
  it("detects when the LCP element identity changes across passes", () => {
    const same = countLcpIdentityChanges([
      {
        element: { tag: "IMG", id: "hero", url: "https://a.com/1.png", size: 100 },
        subParts: null,
      },
      {
        element: { tag: "IMG", id: "hero", url: "https://a.com/1.png", size: 100 },
        subParts: null,
      },
    ]);
    expect(same).toEqual({
      distinctCount: 1,
      changedPasses: 0,
      identities: ["IMG#hero (https://a.com/1.png)"],
    });

    const changed = countLcpIdentityChanges([
      {
        element: { tag: "IMG", id: "hero", url: "https://a.com/1.png", size: 100 },
        subParts: null,
      },
      {
        element: { tag: "H1", id: "title", url: null, size: 80 },
        subParts: null,
      },
      {
        element: { tag: "IMG", id: "hero", url: "https://a.com/1.png", size: 100 },
        subParts: null,
      },
    ]);
    expect(changed.distinctCount).toBe(2);
    expect(changed.changedPasses).toBe(1);
  });
});
