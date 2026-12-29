import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  analyzeHarTransfer,
  createCdpTransferTracker,
  reconcileTransfer,
} from "./nodeMetrics.js";

const tempDirs: string[] = [];
function writeTempHar(entries: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "vt-nm-"));
  tempDirs.push(dir);
  const p = join(dir, "test.har");
  writeFileSync(p, JSON.stringify({ log: { entries } }), "utf8");
  return p;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("createCdpTransferTracker (Issue #3 root-cause fix)", () => {
  it("ignores unmatched Network.loadingFinished events (e.g. iframe srcdoc)", () => {
    const tracker = createCdpTransferTracker();
    tracker.onRequestWillBeSent({
      requestId: "req-1",
      request: { url: "https://example.com/" },
    });
    tracker.onRequestWillBeSent({
      requestId: "req-2",
      request: { url: "https://example.com/.netlify/scripts/hud?variant=public" },
    });
    tracker.onLoadingFinished({ requestId: "req-1", encodedDataLength: 1200 });
    tracker.onLoadingFinished({ requestId: "req-2", encodedDataLength: 11208 });
    // Synthetic srcdoc iframe loadingFinished (no requestWillBeSent)
    tracker.onLoadingFinished({
      requestId: "C68627F79742C738674C57B9224210E4",
      encodedDataLength: 11164,
    });

    expect(tracker.getStats()).toEqual({
      totalEncodedBytes: 12408,
      requestCount: 2,
      ignoredUnmatchedCount: 1,
      ignoredUnmatchedBytes: 11164,
      ignoredNonNetworkCount: 0,
      ignoredBlockedCount: 0,
    });
  });

  it("counts cross-origin iframe requests that have requestWillBeSent", () => {
    const tracker = createCdpTransferTracker();
    tracker.onRequestWillBeSent({
      requestId: "main",
      request: { url: "https://site.example/" },
    });
    tracker.onRequestWillBeSent({
      requestId: "frame-doc",
      request: { url: "https://other.example/frame.html" },
    });
    tracker.onRequestWillBeSent({
      requestId: "frame-js",
      request: { url: "https://other.example/frame.js" },
    });
    tracker.onLoadingFinished({ requestId: "main", encodedDataLength: 500 });
    tracker.onLoadingFinished({ requestId: "frame-doc", encodedDataLength: 300 });
    tracker.onLoadingFinished({ requestId: "frame-js", encodedDataLength: 4000 });
    expect(tracker.getStats().totalEncodedBytes).toBe(4800);
    expect(tracker.getStats().requestCount).toBe(3);
  });

  it("skips non-network schemes (blob:, data:) and blocked URLs consistently with HAR", () => {
    const isBlocked = (url: string) => url.includes("/.netlify/scripts/hud");
    const tracker = createCdpTransferTracker(isBlocked);
    tracker.onRequestWillBeSent({
      requestId: "1",
      request: { url: "https://example.com/" },
    });
    tracker.onRequestWillBeSent({
      requestId: "2",
      request: { url: "blob:https://example.com/uuid" },
    });
    tracker.onRequestWillBeSent({
      requestId: "3",
      request: { url: "data:text/plain;base64,aGVsbG8=" },
    });
    tracker.onRequestWillBeSent({
      requestId: "4",
      request: { url: "https://example.com/.netlify/scripts/hud?variant=public" },
    });
    tracker.onLoadingFinished({ requestId: "1", encodedDataLength: 1024 });
    tracker.onLoadingFinished({ requestId: "2", encodedDataLength: 500 });
    tracker.onLoadingFinished({ requestId: "3", encodedDataLength: 20 });
    tracker.onLoadingFinished({ requestId: "4", encodedDataLength: 11208 });

    expect(tracker.getStats()).toEqual({
      totalEncodedBytes: 1024,
      requestCount: 1,
      ignoredUnmatchedCount: 0,
      ignoredUnmatchedBytes: 0,
      ignoredNonNetworkCount: 2,
      ignoredBlockedCount: 1,
    });

    const harPath = writeTempHar([
      { request: { url: "https://example.com/" }, response: { status: 200, _transferSize: 1024 } },
      { request: { url: "blob:https://example.com/uuid" }, response: { status: -1, _transferSize: -1 } },
      { request: { url: "https://example.com/.netlify/scripts/hud?variant=public" }, response: { status: 0, _transferSize: -1 } },
    ]);
    const analysis = analyzeHarTransfer(harPath, { isBlockedUrl: isBlocked });
    expect(analysis.harKb).toBe(1);
    expect(analysis.skipped).toEqual({ blob: 1, blocked: 1 });
    expect(analysis.unmeasuredCount).toBe(0);

    const recon = reconcileTransfer(1, harPath, 0.05, { isBlockedUrl: isBlocked });
    expect(recon.status).toBe("OK");
  });

  it("handles redirect re-using requestId once", () => {
    const tracker = createCdpTransferTracker();
    tracker.onRequestWillBeSent({
      requestId: "r1",
      request: { url: "http://example.com/" },
    });
    tracker.onRequestWillBeSent({
      requestId: "r1",
      request: { url: "https://example.com/" },
    });
    tracker.onLoadingFinished({ requestId: "r1", encodedDataLength: 2048 });
    expect(tracker.getStats().requestCount).toBe(1);
    expect(tracker.getStats().totalEncodedBytes).toBe(2048);
  });
});
