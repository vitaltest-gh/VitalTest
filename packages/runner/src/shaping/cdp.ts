import type { CDPSession } from "playwright";
import type { Preset } from "@vitaltest/presets";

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
 * Applies preset network and CPU throttling using CDP emulation only.
 * CDP cannot emulate jitter, packet loss, container memory caps, or CPU core count caps,
 * so those are explicitly listed in `notApplied`.
 */
export async function applyCdpShaping(
  cdp: CDPSession,
  preset: Preset,
  mode: "cdp" | "none"
): Promise<AppliedShaping> {
  if (mode === "none") {
    return {
      shapingMethod: "none",
      notApplied: [
        "download bandwidth (downloadKbps)",
        "upload bandwidth (uploadKbps)",
        "latency (rttMs)",
        "jitter (jitterMs)",
        "packet loss (packetLossPct)",
        "CPU slowdown (cpuSlowdown)",
        "memory cap (memoryMb)",
        "CPU core count cap (cpus)",
      ],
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
    notApplied: [
      `jitter (${preset.network.jitterMs} ms - CDP cannot emulate jitter)`,
      `packet loss (${preset.network.packetLossPct}% - CDP cannot emulate packet loss)`,
      `memory cap (${preset.device.memoryMb} MB - requires Docker --memory)`,
      `CPU core count cap (${preset.device.cpus} cpus - requires Docker --cpus)`,
    ],
    details: {
      downloadBytesPerSec,
      uploadBytesPerSec,
      latencyMs,
      cpuSlowdown,
    },
  };
}
