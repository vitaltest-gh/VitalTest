import { describe, expect, it } from "vitest";
import {
  computeDownloadKbps,
  evaluateShapingProbeRtt,
  medianOf,
  parseProbeTarget,
} from "./probe.js";

describe("shaping probe helpers", () => {
  it("computes median for odd and even lists", () => {
    expect(medianOf([])).toBeNull();
    expect(medianOf([10, 30, 20])).toBe(20);
    expect(medianOf([10, 20, 30, 40])).toBe(25);
  });

  it("warns when shaped RTT differs from expected by more than max(25%, 10 ms)", () => {
    // At expected=250 ms, 25% (62.5 ms) governs.
    const ok = evaluateShapingProbeRtt(260, 250);
    expect(ok.warning).toBeNull();
    expect(ok.rttDeltaPct).toBe(4);

    const high = evaluateShapingProbeRtt(350, 250);
    expect(high.warning).toContain("40.0%");
    expect(high.warning).toContain("max(25%, 10 ms) = 62.5 ms");

    const low = evaluateShapingProbeRtt(10, 250);
    expect(low.warning).toContain("-96.0%");

    // At expected=20 ms, the 10 ms floor governs over 25% (5 ms).
    const lowRttWithinFloor = evaluateShapingProbeRtt(26, 20);
    expect(lowRttWithinFloor.warning).toBeNull();
    expect(lowRttWithinFloor.rttDeltaPct).toBe(30);

    const lowRttExactFloor = evaluateShapingProbeRtt(30, 20);
    expect(lowRttExactFloor.warning).toBeNull();
    expect(lowRttExactFloor.rttDeltaPct).toBe(50);

    const lowRttAboveFloor = evaluateShapingProbeRtt(31, 20);
    expect(lowRttAboveFloor.warning).toContain("55.0%");
    expect(lowRttAboveFloor.warning).toContain("max(25%, 10 ms) = 10.0 ms");

    const missing = evaluateShapingProbeRtt(null, 250);
    expect(missing.warning).toContain("could not measure");
  });

  it("computes download throughput in kbps", () => {
    // 1,000,000 bytes in 4 seconds = 8,000,000 bits / 4s = 2000 kbps
    expect(computeDownloadKbps(1_000_000, 4000)).toBe(2000);
    expect(computeDownloadKbps(0, 1000)).toBeNull();
    expect(computeDownloadKbps(1000, 0)).toBeNull();
  });

  it("parses host and default port from URL", () => {
    expect(parseProbeTarget("http://fixture:4173/?weight=heavy")).toEqual({
      host: "fixture",
      port: 4173,
      origin: "http://fixture:4173",
    });
    expect(parseProbeTarget("https://example.com/path")).toEqual({
      host: "example.com",
      port: 443,
      origin: "https://example.com",
    });
  });
});
