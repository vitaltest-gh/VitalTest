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

  it("warns when shaped RTT differs from expected by more than 25%", () => {
    const ok = evaluateShapingProbeRtt(260, 250);
    expect(ok.warning).toBeNull();
    expect(ok.rttDeltaPct).toBe(4);

    const high = evaluateShapingProbeRtt(350, 250);
    expect(high.warning).toContain("40.0%");

    const low = evaluateShapingProbeRtt(10, 250);
    expect(low.warning).toContain("-96.0%");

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
