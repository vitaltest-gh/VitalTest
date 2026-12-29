import { describe, expect, it } from "vitest";
import {
  evaluateTargetHealth,
  getRegistrableSite,
  type SideTargetHealth,
} from "./targetHealth.js";

function healthySide(overrides: Partial<SideTargetHealth> = {}): SideTargetHealth {
  return {
    requestedUrl: "https://app.example.com/",
    requestedOrigin: "https://app.example.com",
    finalUrl: "https://app.example.com/",
    finalOrigin: "https://app.example.com",
    status: 200,
    title: "Demo Store",
    documentBytes: 1500,
    ...overrides,
  };
}

describe("targetHealth", () => {
  it("computes registrable site across subdomains and multi-part suffixes", () => {
    expect(getRegistrableSite("www.example.com")).toBe("example.com");
    expect(getRegistrableSite("preview.shop.co.in")).toBe("shop.co.in");
    expect(getRegistrableSite("localhost")).toBe("localhost");
    expect(getRegistrableSite("127.0.0.1")).toBe("127.0.0.1");
  });

  it("passes healthy targets with different prod vs preview origins", () => {
    const res = evaluateTargetHealth({
      base: healthySide({
        requestedUrl: "https://prod.example.com/",
        requestedOrigin: "https://prod.example.com",
        finalUrl: "https://www.example.com/",
        finalOrigin: "https://www.example.com",
      }),
      head: healthySide({
        requestedUrl: "https://preview-123.vercel.app/",
        requestedOrigin: "https://preview-123.vercel.app",
        finalUrl: "https://preview-123.vercel.app/",
        finalOrigin: "https://preview-123.vercel.app",
      }),
    });
    expect(res.unmeasurable).toBe(true); // prod changed host prod->www while head didn't
  });

  it("allows harmless apex <-> www redirect symmetrically or http->https", () => {
    const res = evaluateTargetHealth({
      base: healthySide({
        requestedUrl: "http://example.com/",
        requestedOrigin: "http://example.com",
        finalUrl: "https://www.example.com/",
        finalOrigin: "https://www.example.com",
      }),
      head: healthySide({
        requestedUrl: "https://preview.vercel.app/",
        requestedOrigin: "https://preview.vercel.app",
        finalUrl: "https://preview.vercel.app/",
        finalOrigin: "https://preview.vercel.app",
      }),
    });
    expect(res.unmeasurable).toBe(false);
    expect(res.reasons).toEqual([]);
    expect(res.warnings).toEqual([]);
  });

  it("flags non-2xx status as UNMEASURABLE", () => {
    const res = evaluateTargetHealth({
      base: healthySide(),
      head: healthySide({ status: 401 }),
    });
    expect(res.unmeasurable).toBe(true);
    expect(res.reasons.some((r) => r.includes("HTTP 401"))).toBe(true);
  });

  it("flags cross-site redirect (e.g. SSO login wall) as UNMEASURABLE", () => {
    const res = evaluateTargetHealth({
      base: healthySide(),
      head: healthySide({
        requestedUrl: "https://preview.vercel.app/",
        requestedOrigin: "https://preview.vercel.app",
        finalUrl: "https://vercel.com/login?next=preview",
        finalOrigin: "https://vercel.com",
        title: "Login – Vercel",
      }),
    });
    expect(res.unmeasurable).toBe(true);
    expect(res.reasons.some((r) => r.includes("different site"))).toBe(true);
    expect(res.warnings.some((w) => w.includes("auth/access wall"))).toBe(true);
  });

  it("flags empty or < 200 byte documents as UNMEASURABLE", () => {
    const res = evaluateTargetHealth({
      base: healthySide(),
      head: healthySide({ documentBytes: 120 }),
    });
    expect(res.unmeasurable).toBe(true);
    expect(res.reasons.some((r) => r.includes("120 bytes"))).toBe(true);
  });

  it("flags asymmetric redirect to another subdomain as UNMEASURABLE", () => {
    const res = evaluateTargetHealth({
      base: healthySide(),
      head: healthySide({
        requestedUrl: "https://app.example.com/",
        requestedOrigin: "https://app.example.com",
        finalUrl: "https://sso.example.com/auth",
        finalOrigin: "https://sso.example.com",
      }),
    });
    expect(res.unmeasurable).toBe(true);
    expect(res.reasons.some((r) => r.includes("redirected differently"))).toBe(true);
  });

  it("warns (without blocking) on auth wall served with HTTP 200 and differing titles", () => {
    const res = evaluateTargetHealth({
      base: healthySide({ title: "Demo Store", status: 200 }),
      head: healthySide({ title: "Sign in to Continue", status: 200, documentBytes: 900 }),
    });
    expect(res.unmeasurable).toBe(false);
    expect(res.warnings.some((w) => w.includes("auth/access wall"))).toBe(true);
    expect(res.warnings.some((w) => w.includes("titles differ"))).toBe(true);
    expect(res.warnings.some((w) => w.includes("Sign in to Continue"))).toBe(false);
  });
});
