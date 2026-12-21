import { describe, expect, it } from "vitest";
import { loadPreset } from "@vitaltest/presets";
import {
  assertNetemAllowedOnHost,
  buildNetemPlan,
  detectContainerFromSignals,
  isLoopbackHostname,
  roundTripLossToOneWayPct,
} from "./netem.js";

describe("netem helpers", () => {
  it("refuses host shaping outside a container unless allowHostShaping is true", () => {
    expect(() =>
      assertNetemAllowedOnHost({ inContainer: false, allowHostShaping: false })
    ).toThrow(/Refusing to run tc netem outside a container.*--allow-host-shaping/);

    expect(() =>
      assertNetemAllowedOnHost({ inContainer: false, allowHostShaping: true })
    ).not.toThrow();

    expect(() =>
      assertNetemAllowedOnHost({ inContainer: true, allowHostShaping: false })
    ).not.toThrow();
  });

  it("detects container environment from marker files or cgroup text", () => {
    expect(
      detectContainerFromSignals({
        hasDockerEnv: true,
        hasContainerEnv: false,
        cgroupText: null,
      })
    ).toBe(true);
    expect(
      detectContainerFromSignals({
        hasDockerEnv: false,
        hasContainerEnv: false,
        cgroupText: "0::/system.slice/docker-abc123.scope",
      })
    ).toBe(true);
    expect(
      detectContainerFromSignals({
        hasDockerEnv: false,
        hasContainerEnv: false,
        cgroupText: "0::/user.slice/user-1000.slice",
      })
    ).toBe(false);
  });

  it("converts round-trip packet loss to equivalent one-way loss", () => {
    expect(roundTripLossToOneWayPct(0)).toBe(0);
    const oneWay = roundTripLossToOneWayPct(3);
    const roundTrip = (1 - (1 - oneWay / 100) ** 2) * 100;
    expect(roundTrip).toBeCloseTo(3, 3);
  });

  it("builds netem args with half RTT delay, half jitter, one-way loss, and directional rates", () => {
    const preset = loadPreset("tier3-patchy-4g");
    const plan = buildNetemPlan(preset, "eth0", "ifb0");

    expect(plan.oneWayDelayMs).toBe(125);
    expect(plan.oneWayJitterMs).toBe(40);
    expect(plan.ingressNetemArgs).toEqual([
      "qdisc",
      "add",
      "dev",
      "ifb0",
      "root",
      "handle",
      "1:0",
      "netem",
      "delay",
      "125ms",
      "40ms",
      "loss",
      `${plan.oneWayLossPct}%`,
      "rate",
      "2500kbit",
    ]);
    expect(plan.egressNetemArgs).toEqual([
      "qdisc",
      "add",
      "dev",
      "eth0",
      "root",
      "handle",
      "1:0",
      "netem",
      "delay",
      "125ms",
      "40ms",
      "loss",
      `${plan.oneWayLossPct}%`,
      "rate",
      "800kbit",
    ]);
    expect(plan.warnings).toEqual([]);
  });

  it("warns when jitterMs > 0 and rttMs === 0", () => {
    const preset = {
      ...loadPreset("tier3-patchy-4g"),
      network: {
        downloadKbps: 2000,
        uploadKbps: 1000,
        rttMs: 0,
        jitterMs: 40,
        packetLossPct: 0,
      },
    };
    const plan = buildNetemPlan(preset, "eth0");
    expect(plan.ingressNetemArgs).not.toContain("delay");
    expect(plan.warnings.some((w) => w.includes("jitterMs=40"))).toBe(true);
  });

  it("identifies loopback hostnames", () => {
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("::1")).toBe(true);
    expect(isLoopbackHostname("fixture")).toBe(false);
  });
});
