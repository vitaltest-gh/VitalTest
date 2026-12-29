import { describe, expect, it } from "vitest";
import {
  createBlockMatcher,
  DEFAULT_BLOCK_PATTERN_ENTRIES,
  DEFAULT_BLOCK_PATTERNS,
  parseMultilineBlockPatterns,
  resolveBlockPatterns,
} from "./blockRequests.js";
import {
  computeResourceDiffFromMaps,
  parseHarEntriesResourceBytes,
} from "./resourceDiff.js";

describe("blockRequests", () => {
  it("documents a source for every built-in default pattern", () => {
    expect(DEFAULT_BLOCK_PATTERN_ENTRIES.length).toBeGreaterThanOrEqual(2);
    for (const entry of DEFAULT_BLOCK_PATTERN_ENTRIES) {
      expect(entry.pattern.length).toBeGreaterThan(0);
      expect(entry.vendor.length).toBeGreaterThan(0);
      expect(entry.source).toMatch(/^https?:\/\/|VitalTest Issue #3/);
    }
    expect(DEFAULT_BLOCK_PATTERNS).toContain("**/.netlify/scripts/hud*");
    expect(DEFAULT_BLOCK_PATTERNS).toContain(
      "https://vercel.live/_next-live/feedback/*"
    );
  });

  it("matches Netlify HUD and Vercel feedback URLs and skips normal assets", () => {
    const matcher = createBlockMatcher(DEFAULT_BLOCK_PATTERNS);
    expect(
      matcher.match(
        "https://ubiquitous-basbousa-eac037.netlify.app/.netlify/scripts/hud?variant=public"
      )
    ).toBe("**/.netlify/scripts/hud*");
    expect(
      matcher.match("https://example.netlify.app/.netlify/scripts/hud")
    ).toBe("**/.netlify/scripts/hud*");
    expect(
      matcher.match("https://vercel.live/_next-live/feedback/feedback.js")
    ).toBe("https://vercel.live/_next-live/feedback/*");
    expect(matcher.match("https://example.com/app.js")).toBeNull();
  });

  it("resolves defaults on/off and multiline custom patterns without duplicates", () => {
    const custom = parseMultilineBlockPatterns(
      "# comment\nhttps://analytics.example/*\n\n**/.netlify/scripts/hud*\n"
    );
    expect(custom).toEqual([
      "https://analytics.example/*",
      "**/.netlify/scripts/hud*",
    ]);

    const withDefaults = resolveBlockPatterns({
      blockDefaults: true,
      customPatterns: custom,
    });
    expect(withDefaults).toEqual([
      "**/.netlify/scripts/hud*",
      "https://vercel.live/_next-live/feedback/*",
      "https://analytics.example/*",
    ]);

    const withoutDefaults = resolveBlockPatterns({
      blockDefaults: false,
      customPatterns: ["https://analytics.example/*"],
    });
    expect(withoutDefaults).toEqual(["https://analytics.example/*"]);
  });

  it("excludes blocked requests from resourceDiff", () => {
    const matcher = createBlockMatcher(DEFAULT_BLOCK_PATTERNS);
    const isBlockedUrl = (url: string) => matcher.match(url) !== null;
    const base = parseHarEntriesResourceBytes(
      [
        {
          request: { method: "GET", url: "https://a.example/app.js" },
          response: { _transferSize: 2048 },
          _resourceType: "script",
        },
        {
          request: {
            method: "GET",
            url: "https://a.example/.netlify/scripts/hud?variant=public",
          },
          response: { _transferSize: 11208 },
          _resourceType: "script",
        },
      ],
      "https://a.example",
      { isBlockedUrl }
    );
    const head = parseHarEntriesResourceBytes(
      [
        {
          request: { method: "GET", url: "https://b.example/app.js" },
          response: { _transferSize: 2048 },
          _resourceType: "script",
        },
      ],
      "https://b.example",
      { isBlockedUrl }
    );
    const diff = computeResourceDiffFromMaps({
      basePasses: [base],
      headPasses: [head],
    });
    expect(diff.rows).toEqual([]);
  });
});
