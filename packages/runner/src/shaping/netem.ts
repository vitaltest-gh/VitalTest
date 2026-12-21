import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { promisify } from "node:util";
import type { Preset } from "@vitaltest/presets";

const execFileAsync = promisify(execFile);

// Explicit high filter priorities so cleanup deletes only our rules when another tool holds ingress/clsact.
const FILTER_PREF_IP = "65000";
const FILTER_PREF_IPV6 = "65001";

export interface NetemPlan {
  iface: string;
  ifbDevice: string;
  oneWayDelayMs: number;
  oneWayJitterMs: number;
  oneWayLossPct: number;
  downloadKbps: number;
  uploadKbps: number;
  egressNetemArgs: string[];
  ingressNetemArgs: string[];
  appliedFeatures: string[];
  warnings: string[];
}

export interface NetemHandle {
  iface: string;
  ifbDevice: string;
  plan: NetemPlan;
  cleanup: () => Promise<void>;
}

export interface NetemAvailability {
  available: boolean;
  reason: string | null;
}

export interface ContainerCheckInput {
  hasDockerEnv: boolean;
  hasContainerEnv: boolean;
  cgroupText: string | null;
}

export function detectContainerFromSignals(input: ContainerCheckInput): boolean {
  if (input.hasDockerEnv || input.hasContainerEnv) {
    return true;
  }
  if (input.cgroupText) {
    return /(docker|containerd|kubepods|podman|lxc)/i.test(input.cgroupText);
  }
  return false;
}

export function isRunningInContainer(): boolean {
  let cgroupText: string | null = null;
  try {
    cgroupText = readFileSync("/proc/1/cgroup", "utf8");
  } catch {
    cgroupText = null;
  }
  return detectContainerFromSignals({
    hasDockerEnv: existsSync("/.dockerenv"),
    hasContainerEnv: existsSync("/run/.containerenv"),
    cgroupText,
  });
}

/**
 * Computes round-trip-equivalent one-way packet loss percentage.
 * If both ingress and egress apply loss `l`, round-trip loss is `1 - (1 - l)^2`.
 * Solving for `l` given target round-trip loss `p` yields `l = 1 - sqrt(1 - p)`.
 */
export function roundTripLossToOneWayPct(roundTripLossPct: number): number {
  if (roundTripLossPct <= 0) return 0;
  const p = Math.min(roundTripLossPct, 99.99) / 100;
  return Number(((1 - Math.sqrt(1 - p)) * 100).toFixed(4));
}

/**
 * Builds the exact `tc netem` arguments for egress (upload on `iface`) and ingress
 * (download redirected to `ifbDevice`).
 *
 * Uses one-way delay = `rttMs / 2` in each direction so total RTT equals `rttMs`.
 * Applies one-way jitter = `jitterMs / 2` in each direction (requires `delay > 0` in netem).
 */
export function buildNetemPlan(
  preset: Preset,
  iface: string,
  ifbDevice: string = "ifb0"
): NetemPlan {
  const oneWayDelayMs = Number((preset.network.rttMs / 2).toFixed(3));
  const oneWayJitterMs = Number((preset.network.jitterMs / 2).toFixed(3));
  const oneWayLossPct = roundTripLossToOneWayPct(preset.network.packetLossPct);
  const warnings: string[] = [];
  const appliedFeatures: string[] = [];

  const sharedTerms: string[] = [];
  if (oneWayDelayMs > 0) {
    if (oneWayJitterMs > 0) {
      sharedTerms.push("delay", `${oneWayDelayMs}ms`, `${oneWayJitterMs}ms`);
      appliedFeatures.push(
        `rtt ${preset.network.rttMs}ms (${oneWayDelayMs}ms one-way)`,
        `jitter ${preset.network.jitterMs}ms (${oneWayJitterMs}ms one-way uniform)`
      );
    } else {
      sharedTerms.push("delay", `${oneWayDelayMs}ms`);
      appliedFeatures.push(
        `rtt ${preset.network.rttMs}ms (${oneWayDelayMs}ms one-way)`
      );
    }
  } else if (oneWayJitterMs > 0) {
    warnings.push(
      `Preset jitterMs=${preset.network.jitterMs} was not applied because tc netem jitter requires non-zero delay (rttMs > 0).`
    );
  }

  if (oneWayLossPct > 0) {
    sharedTerms.push("loss", `${oneWayLossPct}%`);
    appliedFeatures.push(
      `packet loss ${preset.network.packetLossPct}% round-trip (${oneWayLossPct}% one-way)`
    );
  }

  const ingressNetemArgs = [
    "qdisc",
    "add",
    "dev",
    ifbDevice,
    "root",
    "handle",
    "1:0",
    "netem",
    ...sharedTerms,
    "rate",
    `${preset.network.downloadKbps}kbit`,
  ];

  const egressNetemArgs = [
    "qdisc",
    "add",
    "dev",
    iface,
    "root",
    "handle",
    "1:0",
    "netem",
    ...sharedTerms,
    "rate",
    `${preset.network.uploadKbps}kbit`,
  ];

  appliedFeatures.push(
    `download rate ${preset.network.downloadKbps}kbit (via ${ifbDevice})`,
    `upload rate ${preset.network.uploadKbps}kbit (via ${iface})`
  );

  return {
    iface,
    ifbDevice,
    oneWayDelayMs,
    oneWayJitterMs,
    oneWayLossPct,
    downloadKbps: preset.network.downloadKbps,
    uploadKbps: preset.network.uploadKbps,
    egressNetemArgs,
    ingressNetemArgs,
    appliedFeatures,
    warnings,
  };
}

export function assertNetemAllowedOnHost(options: {
  inContainer: boolean;
  allowHostShaping: boolean;
}): void {
  if (!options.inContainer && !options.allowHostShaping) {
    throw new Error(
      "Refusing to run tc netem outside a container because it modifies kernel network qdiscs and can cut off SSH or your dev machine's network. Run inside Docker, or pass --allow-host-shaping if you understand the risk."
    );
  }
}

async function runCmd(cmd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(cmd, args);
}

async function checkLinuxCapNetAdmin(): Promise<boolean> {
  try {
    const status = readFileSync("/proc/self/status", "utf8");
    const match = status.match(/^CapEff:\s+([0-9a-fA-F]+)$/m);
    if (!match?.[1]) return false;
    const capEff = BigInt(`0x${match[1]}`);
    // CAP_NET_ADMIN is capability bit 12.
    return (capEff & (1n << 12n)) !== 0n;
  } catch {
    return false;
  }
}

/**
 * Checks whether kernel `tc netem` shaping is permitted and available in the current environment.
 * Does NOT mutate any network interface.
 */
export async function probeNetemAvailability(options: {
  allowHostShaping: boolean;
}): Promise<NetemAvailability> {
  if (process.platform !== "linux") {
    return {
      available: false,
      reason: `tc netem requires Linux (current platform: ${process.platform})`,
    };
  }

  if (!isRunningInContainer() && !options.allowHostShaping) {
    return {
      available: false,
      reason:
        "Not running inside a container (refusing host shaping without --allow-host-shaping)",
    };
  }

  try {
    await runCmd("tc", ["-V"]);
  } catch {
    return {
      available: false,
      reason: "iproute2 (tc) binary is not installed or not on PATH",
    };
  }

  const hasNetAdmin = await checkLinuxCapNetAdmin();
  if (!hasNetAdmin) {
    return {
      available: false,
      reason: "Missing CAP_NET_ADMIN capability (run Docker with --cap-add=NET_ADMIN)",
    };
  }

  return { available: true, reason: null };
}

export async function getDefaultNetworkInterface(): Promise<string> {
  try {
    const { stdout } = await runCmd("ip", ["route"]);
    const match = stdout.match(/^default\s+.*?\bdev\s+(\S+)/m);
    if (match?.[1]) {
      return match[1];
    }
  } catch {
    // Fall through to global address lookup.
  }

  const { stdout } = await runCmd("ip", ["-o", "-4", "addr", "show", "scope", "global"]);
  for (const line of stdout.split("\n")) {
    const match = line.match(/^\d+:\s+(\S+)\s+/);
    const name = match?.[1];
    if (name && name !== "lo" && !name.startsWith("ifb")) {
      return name;
    }
  }

  throw new Error("Could not detect default network interface for tc netem");
}

async function getIngressSlotKind(iface: string): Promise<"ingress" | "clsact" | null> {
  const { stdout } = await runCmd("tc", ["qdisc", "show", "dev", iface]);
  const match = stdout.match(/^qdisc (ingress|clsact) ffff:/m);
  if (match?.[1] === "ingress" || match?.[1] === "clsact") {
    return match[1];
  }
  return null;
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

/**
 * Applies kernel-level `tc netem` shaping directly (bypassing @sitespeed.io/throttle
 * because v6.2.0 does not support jitter and invokes `sudo` unconditionally).
 *
 * Always call `handle.cleanup()` in a `finally` block (and on SIGINT/SIGTERM).
 * Partial failures during setup trigger cleanup before rethrowing.
 */
export async function applyNetemShaping(
  preset: Preset,
  options: { allowHostShaping: boolean; targetHostname?: string }
): Promise<NetemHandle> {
  if (process.platform !== "linux") {
    throw new Error(
      `tc netem requires Linux (current platform: ${process.platform}). Use --shaping cdp or run inside Docker on Linux.`
    );
  }

  assertNetemAllowedOnHost({
    inContainer: isRunningInContainer(),
    allowHostShaping: options.allowHostShaping,
  });

  const avail = await probeNetemAvailability({
    allowHostShaping: options.allowHostShaping,
  });
  if (!avail.available) {
    throw new Error(`tc netem is unavailable: ${avail.reason}`);
  }

  const iface = await getDefaultNetworkInterface();
  const ifbDevice = "ifb0";
  const plan = buildNetemPlan(preset, iface, ifbDevice);

  if (options.targetHostname && isLoopbackHostname(options.targetHostname)) {
    plan.warnings.push(
      `Target "${options.targetHostname}" is loopback; traffic on lo will bypass shaping on "${iface}". Use a container hostname (e.g. http://fixture:4173) instead.`
    );
  }

  let createdIfb = false;
  let ownedIngressQdisc = false;
  let busySlotKind: "ingress" | "clsact" | null = null;
  let cleaned = false;

  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;

    try {
      await runCmd("tc", ["qdisc", "del", "dev", iface, "root"]);
    } catch {
      // ignore if already removed
    }

    if (ownedIngressQdisc) {
      try {
        await runCmd("tc", ["qdisc", "del", "dev", iface, "ingress"]);
      } catch {
        // ignore if already removed
      }
    } else if (busySlotKind) {
      const parent = busySlotKind === "clsact" ? "ffff:fff2" : "ffff:";
      for (const [protocol, pref] of [
        ["ip", FILTER_PREF_IP],
        ["ipv6", FILTER_PREF_IPV6],
      ] as const) {
        try {
          await runCmd("tc", [
            "filter",
            "del",
            "dev",
            iface,
            "parent",
            parent,
            "protocol",
            protocol,
            "pref",
            pref,
          ]);
        } catch {
          // ignore if already removed
        }
      }
    }

    try {
      await runCmd("tc", ["qdisc", "del", "dev", ifbDevice, "root"]);
    } catch {
      // ignore if already removed
    }

    if (createdIfb) {
      try {
        await runCmd("ip", ["link", "del", ifbDevice]);
      } catch {
        // ignore if already removed
      }
    }
  };

  try {
    // Clear any stale qdiscs left from an earlier aborted run.
    try {
      await runCmd("tc", ["qdisc", "del", "dev", iface, "root"]);
    } catch {
      // ignore
    }
    try {
      await runCmd("tc", ["qdisc", "del", "dev", ifbDevice, "root"]);
    } catch {
      // ignore
    }

    // Best-effort module load; on many kernels `ifb` is built in or preloaded on the host.
    try {
      await runCmd("modprobe", ["ifb", "numifbs=1"]);
    } catch {
      // ignore; creating the link below fails loudly if `ifb` is genuinely unavailable.
    }

    try {
      await runCmd("ip", ["link", "show", ifbDevice]);
    } catch {
      await runCmd("ip", ["link", "add", ifbDevice, "type", "ifb"]);
      createdIfb = true;
    }
    await runCmd("ip", ["link", "set", ifbDevice, "up"]);

    // Redirect ingress traffic from `iface` to `ifb0` so download rate/delay/loss can be shaped.
    try {
      await runCmd("tc", ["qdisc", "add", "dev", iface, "ingress"]);
      ownedIngressQdisc = true;
      for (const protocol of ["ip", "ipv6"] as const) {
        await runCmd("tc", [
          "filter",
          "add",
          "dev",
          iface,
          "parent",
          "ffff:",
          "protocol",
          protocol,
          "u32",
          "match",
          "u32",
          "0",
          "0",
          "flowid",
          "1:1",
          "action",
          "mirred",
          "egress",
          "redirect",
          "dev",
          ifbDevice,
        ]);
      }
    } catch (ingressErr) {
      const existingKind = await getIngressSlotKind(iface);
      if (!existingKind) {
        throw ingressErr;
      }
      busySlotKind = existingKind;
      const parent = existingKind === "clsact" ? "ffff:fff2" : "ffff:";
      for (const [protocol, pref] of [
        ["ip", FILTER_PREF_IP],
        ["ipv6", FILTER_PREF_IPV6],
      ] as const) {
        await runCmd("tc", [
          "filter",
          "add",
          "dev",
          iface,
          "parent",
          parent,
          "protocol",
          protocol,
          "pref",
          pref,
          "u32",
          "match",
          "u32",
          "0",
          "0",
          "flowid",
          "1:1",
          "action",
          "mirred",
          "egress",
          "redirect",
          "dev",
          ifbDevice,
        ]);
      }
    }

    await runCmd("tc", plan.ingressNetemArgs);
    await runCmd("tc", plan.egressNetemArgs);
  } catch (err) {
    await cleanup();
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to apply tc netem on "${iface}" / "${ifbDevice}": ${msg}`
    );
  }

  return { iface, ifbDevice, plan, cleanup };
}
