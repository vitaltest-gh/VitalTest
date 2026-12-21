import { describe, expect, it } from "vitest";
import { parseCgroupLimits } from "./cgroup.js";

describe("parseCgroupLimits", () => {
  it("parses finite cgroup v2 memory.max and cpu.max limits", () => {
    expect(
      parseCgroupLimits({
        memoryMaxV2: "2147483648\n",
        cpuMaxV2: "200000 100000\n",
      })
    ).toEqual({
      memoryMb: 2048,
      cpus: 2,
      source: "cgroup-v2",
    });
  });

  it("treats cgroup v2 'max' values as unlimited (null)", () => {
    expect(
      parseCgroupLimits({
        memoryMaxV2: "max\n",
        cpuMaxV2: "max 100000\n",
      })
    ).toEqual({
      memoryMb: null,
      cpus: null,
      source: "cgroup-v2",
    });
  });

  it("falls back to cgroup v1 and ignores sentinel unlimited memory", () => {
    expect(
      parseCgroupLimits({
        memoryLimitV1: "9223372036854771712\n",
        cpuQuotaV1: "150000\n",
        cpuPeriodV1: "100000\n",
      })
    ).toEqual({
      memoryMb: null,
      cpus: 1.5,
      source: "cgroup-v1",
    });
  });

  it("returns none when no cgroup files exist", () => {
    expect(parseCgroupLimits({})).toEqual({
      memoryMb: null,
      cpus: null,
      source: "none",
    });
  });
});
