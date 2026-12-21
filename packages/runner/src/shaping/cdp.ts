import type { CDPSession } from "playwright";
import type { Preset } from "@vitaltest/presets";
import type { AppliedLimits } from "../cgroup.js";

export type ShapingMode = "auto" | "cdp" | "none" | "netem";
export type ShapingMethod = "netem" | "toxiproxy" | "cdp-emulation" | "none";

export interface AppliedShaping {
  shapingMethod: ShapingMethod;
  notApplied: string[];
  details: {
    downloadBytesPerSec: number | null;
    uploadBytesPerSec: number | null;
    latencyMs: number | null;
    cpuSlowdown: number | null;
  };
}

/**
 * Converts kilobits per second (kbps) to bytes per second (1 kbps = 1000 bits/s = 125 bytes/s).
 */
export function kbpsToBytesPerSec(kbps: number): number {
  return Math.round((kbps * 1000) / 8);
}

/**
 * Lists preset constraints that were NOT enforced based on the active shaping method
 * and actual cgroup limits read from `/sys/fs/cgroup`.
 */
export function buildNotAppliedList(
  preset: Preset,
  method: ShapingMethod,
  appliedLimits: AppliedLimits,
  extraNotApplied: readonly string[] = []
): string[] {
  const notApplied: string[] = [];

  if (method === "none") {
    notApplied.push(
      "download bandwidth (downloadKbps)",
      "upload bandwidth (uploadKbps)",
      "latency (rttMs)",
      "jitter (jitterMs)",
      "packet loss (packetLossPct)",
      "CPU slowdown (cpuSlowdown)"
    );
  } else if (method === "cdp-emulation") {
    notApplied.push(
      `jitter (${preset.network.jitterMs} ms - CDP cannot emulate jitter)`,
      `packet loss (${preset.network.packetLossPct}% - CDP cannot emulate packet loss)`
    );
  }

  notApplied.push(...extraNotApplied);

  if (appliedLimits.memoryMb === null) {
    notApplied.push(
      `memory cap (${preset.device.memoryMb} MB - no cgroup limit detected)`
    );
  }
  if (appliedLimits.cpus === null) {
    notApplied.push(
      `CPU core count cap (${preset.device.cpus} cpus - no cgroup limit detected)`
    );
  }

  return notApplied;
}

/**
 * Applies preset CPU throttling only (used when `tc netem` handles network shaping
 * so network traffic is NOT double-throttled by CDP).
 */
export async function applyCpuOnlyThrottling(
  cdp: CDPSession,
  preset: Preset,
  appliedLimits: AppliedLimits,
  extraNotApplied: readonly string[] = []
): Promise<AppliedShaping> {
  const cpuSlowdown = preset.device.cpuSlowdown;
  await cdp.send("Emulation.setCPUThrottlingRate", {
    rate: cpuSlowdown,
  });

  return {
    shapingMethod: "netem",
    notApplied: buildNotAppliedList(preset, "netem", appliedLimits, extraNotApplied),
    details: {
      downloadBytesPerSec: null,
      uploadBytesPerSec: null,
      latencyMs: null,
      cpuSlowdown,
    },
  };
}

/**
 * Applies preset network and CPU throttling using CDP emulation only.
 * CDP cannot emulate jitter, packet loss, container memory caps, or CPU core count caps,
 * so those are explicitly listed in `notApplied`.
 */
export async function applyCdpShaping(
  cdp: CDPSession,
  preset: Preset,
  mode: "cdp" | "none",
  appliedLimits: AppliedLimits = { memoryMb: null, cpus: null, source: "none" }
): Promise<AppliedShaping> {
  if (mode === "none") {
    return {
      shapingMethod: "none",
      notApplied: buildNotAppliedList(preset, "none", appliedLimits),
      details: {
        downloadBytesPerSec: null,
        uploadBytesPerSec: null,
        latencyMs: null,
        cpuSlowdown: null,
      },
    };
  }

  const downloadBytesPerSec = kbpsToBytesPerSec(preset.network.downloadKbps);
  const uploadBytesPerSec = kbpsToBytesPerSec(preset.network.uploadKbps);
  const latencyMs = preset.network.rttMs;
  const cpuSlowdown = preset.device.cpuSlowdown;

  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: latencyMs,
    downloadThroughput: downloadBytesPerSec,
    uploadThroughput: uploadBytesPerSec,
  });
  await cdp.send("Emulation.setCPUThrottlingRate", {
    rate: cpuSlowdown,
  });

  return {
    shapingMethod: "cdp-emulation",
    notApplied: buildNotAppliedList(preset, "cdp-emulation", appliedLimits),
    details: {
      downloadBytesPerSec,
      uploadBytesPerSec,
      latencyMs,
      cpuSlowdown,
    },
  };
}
