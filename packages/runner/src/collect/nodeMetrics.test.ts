import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkTransferReconciliation,
  computeHarTransferredKb,
  HAR_RECONCILE_TOLERANCE_RATIO,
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

describe("HAR transfer size and reconciliation", () => {
  it("sums _transferSize when present (Playwright mode: full)", () => {
    const harPath = writeTempHar("full.har", {
      log: {
        entries: [
          { response: { _transferSize: 1024, headersSize: 200, bodySize: 824 } },
          { response: { _transferSize: 2048, headersSize: 100, bodySize: 1948 } },
        ],
      },
    });
    expect(computeHarTransferredKb(harPath)).toBe(3);
  });

  it("falls back to headersSize + bodySize when both are non-negative", () => {
    const harPath = writeTempHar("fallback.har", {
      log: {
        entries: [{ response: { headersSize: 256, bodySize: 768 } }],
      },
    });
    expect(computeHarTransferredKb(harPath)).toBe(1);
  });

  it("returns null instead of 0 for minimal-mode HAR entries with -1 sizes", () => {
    const harPath = writeTempHar("minimal.har", {
      log: {
        entries: [{ response: { headersSize: -1, bodySize: -1 } }],
      },
    });
    expect(computeHarTransferredKb(harPath)).toBeNull();
  });

  it("passes reconciliation within tolerance and throws loudly outside tolerance", () => {
    expect(() => checkTransferReconciliation(100, 96)).not.toThrow();
    expect(() => checkTransferReconciliation(0, 0)).not.toThrow();
    expect(() =>
      checkTransferReconciliation(1000, 1000 * (1 - HAR_RECONCILE_TOLERANCE_RATIO - 0.01))
    ).toThrow(/Transfer size mismatch/);
    expect(() => checkTransferReconciliation(1030, 0)).toThrow(
      /Transfer size mismatch/
    );
    expect(() => checkTransferReconciliation(1030, null)).toThrow(
      /HAR transfer reconciliation failed/
    );
  });
});
