import { describe, expect, it } from "vitest";
import {
  formatResultsMarkdown,
  type ResultsSummaryInput,
} from "./summarizeResults.js";

function makeFixture(overrides: Partial<ResultsSummaryInput> = {}): ResultsSummaryInput {
  return {
    passCount: 3,
    validPassCount: 3,
    cpuThrottleRetryCount: 1,
    insufficientValidPasses: false,
    metrics: {
      lcpMs: { median: 640 },
      tbtMs: { median: 12 },
    },
    passes: [
      {
        attempt: 1,
        valid: true,
        invalidReason: null,
        cpuThrottle: {
          requestedRate: 4,
          baselineMs: 63.6,
          preEffectiveSlowdown: 3.4,
          postEffectiveSlowdown: 3.5,
          cpuThrottleVerified: true,
        },
      },
      {
        attempt: 2,
        valid: false,
        invalidReason: "Pre-flow effective CPU slowdown 1.02x outside [2.8x, 5.6x]",
        cpuThrottle: {
          requestedRate: 4,
          baselineMs: 63.2,
          preEffectiveSlowdown: 1.02,
          postEffectiveSlowdown: 0.92,
          cpuThrottleVerified: false,
        },
      },
    ],
    environment: {
      shapingMethod: "netem",
      shapingProbe: {
        shapedRttMs: 253.5,
        expectedRttMs: 250,
        achievedDownloadKbps: 2369.5,
        expectedDownloadKbps: 2500,
      },
    },
    warnings: ["Replaced 1 invalid pass(es)."],
    ...overrides,
  };
}

describe("formatResultsMarkdown", () => {
  it("renders shaping, attempts, probe, medians, and warnings", () => {
    const md = formatResultsMarkdown(makeFixture(), "netem-run-1");
    expect(md).toContain("### netem-run-1");
    expect(md).toContain("`netem`");
    expect(md).toContain("| 3/3 | 2 | 1 |");
    expect(md).toContain("253.5 ms / 250 ms");
    expect(md).toContain("2369.5 kbps / 2500 kbps");
    expect(md).toContain("640.0 ms");
    expect(md).toContain("12.0 ms");
    expect(md).toContain("| 1 | true | 63.6 | 3.4x | 3.5x | - |");
    expect(md).toContain("| 2 | false | 63.2 | 1.0x | 0.9x | Pre-flow effective CPU slowdown 1.02x outside [2.8x, 5.6x] |");
    expect(md).toContain("- Replaced 1 invalid pass(es).");
  });

  it("renders 'suppressed' medians when insufficientValidPasses is true", () => {
    const md = formatResultsMarkdown(
      makeFixture({
        validPassCount: 1,
        insufficientValidPasses: true,
        metrics: { lcpMs: { median: null }, tbtMs: { median: null } },
      }),
      "netem-insufficient"
    );
    expect(md).toContain("| suppressed | suppressed |");
  });
});
