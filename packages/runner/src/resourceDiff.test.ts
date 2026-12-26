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
  it("drops query strings and ignores non-network schemes in buildResourceKey", () => {
    expect(buildResourceKey("https://example.com/a.js?v=123#top", "get")).toEqual({
      key: "GET https://example.com/a.js",
      method: "GET",
      url: "https://example.com/a.js",
    });
    expect(buildResourceKey("blob:https://example.com/uuid-1")).toBeNull();
    expect(buildResourceKey("data:image/png;base64,abc")).toBeNull();
    expect(buildResourceKey("about:blank")).toBeNull();
    expect(buildResourceKey("file:///tmp/a.html")).toBeNull();
  });

  it("classifies new, removed, larger, and smaller resources and ignores cache-busting queries", () => {
    const base = [
      parseHarEntriesResourceBytes([
        entry("https://app.test/app.js?v=1", 10_240, "script"),
        entry("https://app.test/old.css?hash=aaa", 4_096, "stylesheet"),
        entry("https://app.test/shrink.js", 20_480, "script"),
        entry("https://app.test/tiny.png", 1_000, "image"),
      ]),
    ];
    const head = [
      parseHarEntriesResourceBytes([
        entry("https://app.test/app.js?v=2", 15_360, "script"),
        entry("https://app.test/new.js?cachebust=99", 8_192, "script"),
        entry("https://app.test/shrink.js", 10_240, "script"),
        entry("https://app.test/tiny.png", 1_500, "image"), // delta = 500 B < 1 KB
      ]),
    ];

    const diff = computeResourceDiffFromMaps({ basePasses: base, headPasses: head });
    expect(diff.rows.map((r) => [r.key, r.label, r.deltaBytes])).toEqual([
      ["GET https://app.test/shrink.js", "smaller", -10_240],
      ["GET https://app.test/new.js", "new", 8_192],
      ["GET https://app.test/app.js", "larger", 5_120],
      ["GET https://app.test/old.css", "removed", -4_096],
    ]);
  });

  it("ignores entries without valid sizes and blob/data schemes", () => {
    const base = [
      parseHarEntriesResourceBytes([
        entry("https://app.test/no-size.js", -1, "script"),
        entry("https://app.test/missing-size.js", undefined, "script"),
        entry("blob:https://app.test/1234", 50_000, "script"),
        entry("data:text/plain;base64,AAAA", 50_000, "other"),
        entry("https://app.test/ok.js", 2_048, "script"),
      ]),
    ];
    const head = [
      parseHarEntriesResourceBytes([
        entry("https://app.test/no-size.js", 9_999, "script"),
        entry("https://app.test/ok.js", 2_048, "script"),
      ]),
    ];

    const diff = computeResourceDiffFromMaps({ basePasses: base, headPasses: head });
    expect(diff.rows).toHaveLength(1);
    expect(diff.rows[0]?.key).toBe("GET https://app.test/no-size.js");
    expect(diff.rows[0]?.baseMedianBytes).toBe(0);
    expect(diff.rows[0]?.headMedianBytes).toBe(9_999);
    expect(diff.rows[0]?.label).toBe("new");
  });

  it("treats missing entries as 0 when computing per-side medians across passes", () => {
    // base: [0, 0, 10240] -> median 0
    // head: [0, 10240, 10240] -> median 10240
    const base = [
      parseHarEntriesResourceBytes([]),
      parseHarEntriesResourceBytes([]),
      parseHarEntriesResourceBytes([entry("https://app.test/flaky.js", 10_240)]),
    ];
    const head = [
      parseHarEntriesResourceBytes([]),
      parseHarEntriesResourceBytes([entry("https://app.test/flaky.js", 10_240)]),
      parseHarEntriesResourceBytes([entry("https://app.test/flaky.js", 10_240)]),
    ];

    const diff = computeResourceDiffFromMaps({ basePasses: base, headPasses: head });
    expect(diff.rows).toHaveLength(1);
    expect(diff.rows[0]).toMatchObject({
      key: "GET https://app.test/flaky.js",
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
      headEntries.push(entry(`https://app.test/${name}`, 5_096)); // exact tie: +4096 B each
    }
    const diff = computeResourceDiffFromMaps({
      basePasses: [parseHarEntriesResourceBytes(baseEntries)],
      headPasses: [parseHarEntriesResourceBytes(headEntries)],
    });
    expect(diff.rows).toHaveLength(10);
    expect(diff.rows[0]?.key).toBe("GET https://app.test/r00.js");
    expect(diff.rows[9]?.key).toBe("GET https://app.test/r09.js");
  });
});
