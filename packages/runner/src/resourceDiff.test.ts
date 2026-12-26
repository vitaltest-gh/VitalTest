import { describe, expect, it } from "vitest";
import {
  buildResourceKey,
  computeResourceDiffFromMaps,
  parseHarEntriesResourceBytes,
} from "./resourceDiff.js";

function entry(
  url: string,
  transferSize: number | undefined,
  resourceType: string = "script",
  method: string = "GET"
) {
  return {
    request: { method, url },
    response: transferSize === undefined ? {} : { _transferSize: transferSize },
    _resourceType: resourceType,
  };
}

describe("resourceDiff", () => {
  it("normalizes the document origin to (site), keeps third-party origins distinct, drops query strings, and ignores non-network schemes", () => {
    expect(
      buildResourceKey("http://base:8080/hero.bmp?v=1", "get", "http://base:8080")
    ).toEqual({
      key: "GET (site)/hero.bmp",
      method: "GET",
      url: "(site)/hero.bmp",
    });
    expect(
      buildResourceKey(
        "https://cdn.third.example/lib.js?v=1",
        "GET",
        "https://app.example"
      )
    ).toEqual({
      key: "GET https://cdn.third.example/lib.js",
      method: "GET",
      url: "https://cdn.third.example/lib.js",
    });
    expect(buildResourceKey("blob:https://example.com/uuid-1")).toBeNull();
    expect(buildResourceKey("data:image/png;base64,abc")).toBeNull();
    expect(buildResourceKey("about:blank")).toBeNull();
    expect(buildResourceKey("file:///tmp/a.html")).toBeNull();
  });

  it("static mode base:8080 vs head:8080 reports hero.bmp as ONE 'larger' row", () => {
    const base = [
      parseHarEntriesResourceBytes(
        [
          entry("http://base:8080/", 1_200, "document"),
          entry("http://base:8080/styles.css", 1_024, "stylesheet"),
          entry("http://base:8080/hero.bmp", 79_854, "image"),
        ],
        "http://base:8080"
      ),
    ];
    const head = [
      parseHarEntriesResourceBytes(
        [
          entry("http://head:8080/", 1_200, "document"),
          entry("http://head:8080/styles.css", 1_024, "stylesheet"),
          entry("http://head:8080/hero.bmp", 249_654, "image"),
        ],
        "http://head:8080"
      ),
    ];

    const diff = computeResourceDiffFromMaps({ basePasses: base, headPasses: head });
    expect(diff.rows).toHaveLength(1);
    expect(diff.rows[0]).toMatchObject({
      key: "GET (site)/hero.bmp",
      label: "larger",
      resourceType: "image",
      baseMedianBytes: 79_854,
      headMedianBytes: 249_654,
      deltaBytes: 169_800,
    });
    expect(diff.keyRule).toBe(
      "method + path; the page's own origin is treated as the same site on both sides"
    );
  });

  it("unchanged page across different origins yields ZERO rows", () => {
    const base = [
      parseHarEntriesResourceBytes(
        [
          entry("https://prod.example.com/", 4_000, "document"),
          entry("https://prod.example.com/app.js?v=1", 40_000, "script"),
          entry("https://analytics.vendor.com/tag.js", 12_000, "script"),
        ],
        "https://prod.example.com"
      ),
    ];
    const head = [
      parseHarEntriesResourceBytes(
        [
          entry("https://pr-42.preview.example.com/", 4_000, "document"),
          entry("https://pr-42.preview.example.com/app.js?v=2", 40_000, "script"),
          entry("https://analytics.vendor.com/tag.js", 12_000, "script"),
        ],
        "https://pr-42.preview.example.com"
      ),
    ];
    const diff = computeResourceDiffFromMaps({ basePasses: base, headPasses: head });
    expect(diff.rows).toEqual([]);
  });

  it("handles www -> apex redirect using final document origin", () => {
    // Base served directly on apex; head redirected from www -> apex (so final documentOrigin is apex).
    const base = [
      parseHarEntriesResourceBytes(
        [entry("https://shop.example/hero.jpg", 50_000, "image")],
        "https://shop.example"
      ),
    ];
    const head = [
      parseHarEntriesResourceBytes(
        [entry("https://shop.example/hero.jpg", 80_000, "image")],
        "https://shop.example"
      ),
    ];
    const diff = computeResourceDiffFromMaps({ basePasses: base, headPasses: head });
    expect(diff.rows).toHaveLength(1);
    expect(diff.rows[0]).toMatchObject({
      key: "GET (site)/hero.jpg",
      label: "larger",
      deltaBytes: 30_000,
    });
  });

  it("keeps identical third-party scripts unchanged, flags differing third-party hosts as removed + new", () => {
    const base = [
      parseHarEntriesResourceBytes(
        [
          entry("https://shared.cdn.example/sdk.js", 25_000, "script"),
          entry("https://vendor-a.example/widget.js", 10_000, "script"),
        ],
        "https://site.example"
      ),
    ];
    const head = [
      parseHarEntriesResourceBytes(
        [
          entry("https://shared.cdn.example/sdk.js", 25_000, "script"),
          entry("https://vendor-b.example/widget.js", 10_000, "script"),
        ],
        "https://site.example"
      ),
    ];
    const diff = computeResourceDiffFromMaps({ basePasses: base, headPasses: head });
    expect(diff.rows.map((r) => [r.key, r.label])).toEqual([
      ["GET https://vendor-a.example/widget.js", "removed"],
      ["GET https://vendor-b.example/widget.js", "new"],
    ]);
  });

  it("shows a resource moved from the site origin to a CDN as removed + new", () => {
    const base = [
      parseHarEntriesResourceBytes(
        [entry("https://site.example/banner.png", 60_000, "image")],
        "https://site.example"
      ),
    ];
    const head = [
      parseHarEntriesResourceBytes(
        [entry("https://images.cdn.example/banner.png", 60_000, "image")],
        "https://site.example"
      ),
    ];
    const diff = computeResourceDiffFromMaps({ basePasses: base, headPasses: head });
    expect(diff.rows.map((r) => [r.key, r.label, r.deltaBytes])).toEqual([
      ["GET (site)/banner.png", "removed", -60_000],
      ["GET https://images.cdn.example/banner.png", "new", 60_000],
    ]);
  });

  it("classifies new, removed, larger, and smaller resources and ignores cache-busting queries", () => {
    const base = [
      parseHarEntriesResourceBytes(
        [
          entry("https://app.test/app.js?v=1", 10_240, "script"),
          entry("https://app.test/old.css?hash=aaa", 4_096, "stylesheet"),
          entry("https://app.test/shrink.js", 20_480, "script"),
          entry("https://app.test/tiny.png", 1_000, "image"),
        ],
        "https://app.test"
      ),
    ];
    const head = [
      parseHarEntriesResourceBytes(
        [
          entry("https://app.test/app.js?v=2", 15_360, "script"),
          entry("https://app.test/new.js?cachebust=99", 8_192, "script"),
          entry("https://app.test/shrink.js", 10_240, "script"),
          entry("https://app.test/tiny.png", 1_500, "image"),
        ],
        "https://app.test"
      ),
    ];

    const diff = computeResourceDiffFromMaps({ basePasses: base, headPasses: head });
    expect(diff.rows.map((r) => [r.key, r.label, r.deltaBytes])).toEqual([
      ["GET (site)/shrink.js", "smaller", -10_240],
      ["GET (site)/new.js", "new", 8_192],
      ["GET (site)/app.js", "larger", 5_120],
      ["GET (site)/old.css", "removed", -4_096],
    ]);
  });

  it("ignores entries without valid sizes and blob/data schemes", () => {
    const base = [
      parseHarEntriesResourceBytes(
        [
          entry("https://app.test/no-size.js", -1, "script"),
          entry("https://app.test/missing-size.js", undefined, "script"),
          entry("blob:https://app.test/1234", 50_000, "script"),
          entry("data:text/plain;base64,AAAA", 50_000, "other"),
          entry("https://app.test/ok.js", 2_048, "script"),
        ],
        "https://app.test"
      ),
    ];
    const head = [
      parseHarEntriesResourceBytes(
        [
          entry("https://app.test/no-size.js", 9_999, "script"),
          entry("https://app.test/ok.js", 2_048, "script"),
        ],
        "https://app.test"
      ),
    ];

    const diff = computeResourceDiffFromMaps({ basePasses: base, headPasses: head });
    expect(diff.rows).toHaveLength(1);
    expect(diff.rows[0]?.key).toBe("GET (site)/no-size.js");
    expect(diff.rows[0]?.label).toBe("new");
  });

  it("treats missing entries as 0 when computing per-side medians across passes", () => {
    const base = [
      parseHarEntriesResourceBytes([], "https://app.test"),
      parseHarEntriesResourceBytes([], "https://app.test"),
      parseHarEntriesResourceBytes(
        [entry("https://app.test/flaky.js", 10_240)],
        "https://app.test"
      ),
    ];
    const head = [
      parseHarEntriesResourceBytes([], "https://app.test"),
      parseHarEntriesResourceBytes(
        [entry("https://app.test/flaky.js", 10_240)],
        "https://app.test"
      ),
      parseHarEntriesResourceBytes(
        [entry("https://app.test/flaky.js", 10_240)],
        "https://app.test"
      ),
    ];

    const diff = computeResourceDiffFromMaps({ basePasses: base, headPasses: head });
    expect(diff.rows).toHaveLength(1);
    expect(diff.rows[0]).toMatchObject({
      key: "GET (site)/flaky.js",
      label: "new",
      baseMedianBytes: 0,
      headMedianBytes: 10_240,
      deltaBytes: 10_240,
    });
  });

  it("breaks |delta| ties deterministically by key and caps at 10 rows", () => {
    const baseEntries = [];
    const headEntries = [];
    for (let i = 0; i < 12; i += 1) {
      const name = `r${String(i).padStart(2, "0")}.js`;
      baseEntries.push(entry(`https://app.test/${name}`, 1_000));
      headEntries.push(entry(`https://app.test/${name}`, 5_096));
    }
    const diff = computeResourceDiffFromMaps({
      basePasses: [parseHarEntriesResourceBytes(baseEntries, "https://app.test")],
      headPasses: [parseHarEntriesResourceBytes(headEntries, "https://app.test")],
    });
    expect(diff.rows).toHaveLength(10);
    expect(diff.rows[0]?.key).toBe("GET (site)/r00.js");
    expect(diff.rows[9]?.key).toBe("GET (site)/r09.js");
  });
});
