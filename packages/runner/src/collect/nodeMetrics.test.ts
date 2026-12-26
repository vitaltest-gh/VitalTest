import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatTransferReconciliationWarnings,
  reconcileTransfer,
} from "./nodeMetrics.js";

const tempDirs: string[] = [];

function writeTempHar(name: string, payload: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "vitaltest-har-test-"));
  tempDirs.push(dir);
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(payload), "utf8");
  return path;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("scheme-aware HAR transfer reconciliation (non-throwing)", () => {
  it("(i) skips blob: entry with -1 sizes and reconciles http entries as OK", () => {
    const harPath = writeTempHar("blob-and-http.har", {
      log: {
        entries: [
          {
            request: { url: "https://example.com/" },
            response: { status: 200, _transferSize: 2048, headersSize: 200, bodySize: 1848 },
            _resourceType: "document",
          },
          {
            request: { url: "blob:https://example.com/9c6cf714-f85d-4423-a896-279650a087f4" },
            response: { status: -1, _transferSize: -1, headersSize: -1, bodySize: -1 },
            _resourceType: "script",
          },
          {
            request: { url: "data:image/svg+xml;base64,AAAA" },
            response: { status: 200, _transferSize: -1, headersSize: -1, bodySize: -1 },
            _resourceType: "image",
          },
        ],
      },
    });
    const recon = reconcileTransfer(2, harPath);
    expect(recon.status).toBe("OK");
    expect(recon.harKb).toBe(2);
    expect(recon.diffPct).toBe(0);
    expect(recon.skipped).toEqual({ blob: 1, data: 1 });
    expect(recon.unmeasuredCount).toBe(0);
    expect(formatTransferReconciliationWarnings(recon)).toEqual([]);
  });

  it("(ii) counts 206 partial-content media entries normally", () => {
    const harPath = writeTempHar("hls-206.har", {
      log: {
        entries: [
          {
            request: { url: "https://hls.example.com/index.m3u8" },
            response: { status: 206, _transferSize: 1024, headersSize: 0, bodySize: 1024 },
            _resourceType: "media",
          },
          {
            request: { url: "https://hls.example.com/seg0.ts" },
            response: { status: 206, _transferSize: 542720, headersSize: 0, bodySize: 542720 },
            _resourceType: "media",
          },
        ],
      },
    });
    const recon = reconcileTransfer(531, harPath);
    expect(recon.status).toBe("OK");
    expect(recon.harKb).toBe(531);
    expect(recon.unmeasuredCount).toBe(0);
  });

  it("(iii) flags OK_WITH_UNMEASURED when an http entry has -1 sizes but total is within tolerance", () => {
    const harPath = writeTempHar("unmeasured-ok.har", {
      log: {
        entries: [
          {
            request: { url: "https://example.com/app.js" },
            response: { status: 200, _transferSize: 100 * 1024 },
            _resourceType: "script",
          },
          {
            request: { url: "https://example.com/beacon" },
            response: { status: -1, _transferSize: -1, headersSize: -1, bodySize: -1 },
            _resourceType: "ping",
          },
        ],
      },
    });
    const recon = reconcileTransfer(101, harPath);
    expect(recon.status).toBe("OK_WITH_UNMEASURED");
    expect(recon.harKb).toBe(100);
    expect(recon.unmeasuredCount).toBe(1);
    expect(recon.unmeasured[0]).toEqual({
      url: "https://example.com/beacon",
      status: -1,
      resourceType: "ping",
    });
    expect(formatTransferReconciliationWarnings(recon)[0]).toContain(
      "OK_WITH_UNMEASURED"
    );
  });

  it("(iv) returns MISMATCH without throwing when missing http sizes push diff beyond tolerance", () => {
    const harPath = writeTempHar("unmeasured-mismatch.har", {
      log: {
        entries: [
          {
            request: { url: "https://example.com/a.js" },
            response: { status: 200, _transferSize: 50 * 1024 },
            _resourceType: "script",
          },
          {
            request: { url: "https://example.com/big.bin" },
            response: { status: 200, _transferSize: -1, headersSize: -1, bodySize: -1 },
            _resourceType: "other",
          },
        ],
      },
    });
    const recon = reconcileTransfer(100, harPath);
    expect(recon.status).toBe("MISMATCH");
    expect(recon.harKb).toBe(50);
    expect(recon.diffPct).toBe(50);
    expect(recon.unmeasuredCount).toBe(1);
    expect(formatTransferReconciliationWarnings(recon)[0]).toContain("UNVERIFIED");
  });

  it("(v) returns MISMATCH when HAR sums to 0 while CDP > 0", () => {
    const harPath = writeTempHar("zero-har.har", {
      log: {
        entries: [
          {
            request: { url: "https://example.com/broken" },
            response: { status: -1, _transferSize: -1, headersSize: -1, bodySize: -1 },
            _resourceType: "document",
          },
        ],
      },
    });
    const recon = reconcileTransfer(500, harPath);
    expect(recon.status).toBe("MISMATCH");
    expect(recon.harKb).toBe(0);
    expect(recon.diffPct).toBe(100);
  });

  it("(vi) handles empty HAR (OK if CDP is 0, MISMATCH if CDP > 0)", () => {
    const harPath = writeTempHar("empty.har", {
      log: { entries: [] },
    });
    expect(reconcileTransfer(0, harPath).status).toBe("OK");
    expect(reconcileTransfer(25, harPath).status).toBe("MISMATCH");
  });

  it("(vii) records status 0 and _failureText entries as unmeasured without throwing", () => {
    const harPath = writeTempHar("failed-entries.har", {
      log: {
        entries: [
          {
            request: { url: "https://example.com/" },
            response: { status: 200, _transferSize: 100 * 1024 },
            _resourceType: "document",
          },
          {
            request: { url: "https://analytics.example.com/collect" },
            response: { status: 0, _failureText: "net::ERR_ABORTED" },
            _resourceType: "fetch",
          },
        ],
      },
    });
    const recon = reconcileTransfer(100, harPath);
    expect(recon.status).toBe("OK_WITH_UNMEASURED");
    expect(recon.unmeasuredCount).toBe(1);
    expect(recon.unmeasured[0]).toEqual({
      url: "https://analytics.example.com/collect",
      status: 0,
      resourceType: "fetch",
    });
  });
});
