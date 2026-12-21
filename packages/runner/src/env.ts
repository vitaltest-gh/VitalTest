import { readFileSync } from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import type { Preset } from "@vitaltest/presets";
import type { CpuBenchmarkResult } from "./benchmark.js";
import type { AppliedLimits } from "./cgroup.js";
import type { ShapingMethod } from "./shaping/cdp.js";
import type { ShapingProbeResult } from "./shaping/probe.js";

const require = createRequire(import.meta.url);

function getPlaywrightVersion(): string {
  try {
    const pkgPath = require.resolve("playwright/package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

export interface EnvironmentBlock {
  preset: {
    name: string;
    schemaVersion: number;
    verified: boolean;
    source: string;
    origin: "builtin" | "custom";
    path: string | null;
  };
  shapingMethod: ShapingMethod;
  shapingFallbackReason: string | null;
  appliedLimits: AppliedLimits;
  notApplied: string[];
  shapingProbe: ShapingProbeResult | null;
  versions: {
    node: string;
    playwright: string;
    chromium: string;
  };
  host: {
    platform: string;
    arch: string;
    osRelease: string;
    cpuModel: string;
    cpuCores: number;
    totalMemoryMb: number;
  };
  cpuBenchmark: CpuBenchmarkResult;
  heapSampleIntervalMs: number;
}

export function buildEnvironmentBlock(params: {
  preset: Preset;
  presetOrigin?: "builtin" | "custom";
  presetPath?: string | null;
  shapingMethod: ShapingMethod;
  shapingFallbackReason: string | null;
  appliedLimits: AppliedLimits;
  notApplied: string[];
  shapingProbe: ShapingProbeResult | null;
  chromiumVersion: string;
  cpuBenchmark: CpuBenchmarkResult;
  heapSampleIntervalMs: number;
}): EnvironmentBlock {
  const cpus = os.cpus();
  const cpuModel = cpus[0]?.model?.trim() || "unknown";

  return {
    preset: {
      name: params.preset.name,
      schemaVersion: params.preset.schemaVersion,
      verified: params.preset.provenance.verified,
      source: params.preset.provenance.source,
      origin: params.presetOrigin ?? "builtin",
      path: params.presetPath ?? null,
    },
    shapingMethod: params.shapingMethod,
    shapingFallbackReason: params.shapingFallbackReason,
    appliedLimits: params.appliedLimits,
    notApplied: [...params.notApplied],
    shapingProbe: params.shapingProbe,
    versions: {
      node: process.version,
      playwright: getPlaywrightVersion(),
      chromium: params.chromiumVersion,
    },
    host: {
      platform: os.platform(),
      arch: os.arch(),
      osRelease: os.release(),
      cpuModel,
      cpuCores: cpus.length,
      totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
    },
    cpuBenchmark: params.cpuBenchmark,
    heapSampleIntervalMs: params.heapSampleIntervalMs,
  };
}
