import { describe, expect, it } from "vitest";
import {
  computeLcpBreakdown,
  countLcpIdentityChanges,
} from "./lcpBreakdown.js";

describe("computeLcpBreakdown (hand-computed web.dev sub-parts)", () => {
  it("computes all 4 sub-parts for an image/resource LCP", () => {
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
        requestStart: 200,
        responseEnd: 850,
      },
    });
    expect(res.subParts).toEqual({
      ttfbMs: 120,
      resourceLoadDelayMs: 80,
      resourceLoadDurationMs: 650,
      elementRenderDelayMs: 150,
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
      resourceLoadDurationMs: null,
      elementRenderDelayMs: 500,
    });
  });

  it("returns null subParts when lcpMs is missing and clamps tiny negative clock skew to 0", () => {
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
        resourceTiming: { requestStart: 180, responseEnd: 410 },
      }).subParts
    ).toEqual({
      ttfbMs: 200,
      resourceLoadDelayMs: 0,
      resourceLoadDurationMs: 230,
      elementRenderDelayMs: 0,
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
