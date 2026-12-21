import { readFileSync } from "node:fs";

export interface AppliedLimits {
  memoryMb: number | null;
  cpus: number | null;
  source: "cgroup-v2" | "cgroup-v1" | "none";
}

export interface RawCgroupFiles {
  memoryMaxV2?: string | null;
  cpuMaxV2?: string | null;
  memoryLimitV1?: string | null;
  cpuQuotaV1?: string | null;
  cpuPeriodV1?: string | null;
}

// Kernel reports very large sentinel values (e.g. 9223372036854771712) when cgroup v1 memory is unlimited.
const CGROUP_V1_UNLIMITED_BYTES = 1e15;

/**
 * Pure parser for Linux cgroup v2 (`memory.max`, `cpu.max`) and cgroup v1
 * (`memory.limit_in_bytes`, `cpu.cfs_quota_us`, `cpu.cfs_period_us`) files.
 */
export function parseCgroupLimits(raw: RawCgroupFiles): AppliedLimits {
  let memoryMb: number | null = null;
  let cpus: number | null = null;
  let usedV2 = false;
  let usedV1 = false;

  if (typeof raw.memoryMaxV2 === "string") {
    usedV2 = true;
    const trimmed = raw.memoryMaxV2.trim();
    if (trimmed !== "" && trimmed !== "max") {
      const bytes = Number(trimmed);
      if (Number.isFinite(bytes) && bytes > 0) {
        memoryMb = Math.round(bytes / (1024 * 1024));
      }
    }
  }

  if (typeof raw.cpuMaxV2 === "string") {
    usedV2 = true;
    const parts = raw.cpuMaxV2.trim().split(/\s+/);
    const quotaRaw = parts[0];
    const periodRaw = parts[1];
    if (quotaRaw && quotaRaw !== "max" && periodRaw) {
      const quota = Number(quotaRaw);
      const period = Number(periodRaw);
      if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
        cpus = Number((quota / period).toFixed(3));
      }
    }
  }

  if (usedV2) {
    return { memoryMb, cpus, source: "cgroup-v2" };
  }

  if (typeof raw.memoryLimitV1 === "string") {
    usedV1 = true;
    const bytes = Number(raw.memoryLimitV1.trim());
    if (Number.isFinite(bytes) && bytes > 0 && bytes < CGROUP_V1_UNLIMITED_BYTES) {
      memoryMb = Math.round(bytes / (1024 * 1024));
    }
  }

  if (typeof raw.cpuQuotaV1 === "string" && typeof raw.cpuPeriodV1 === "string") {
    usedV1 = true;
    const quota = Number(raw.cpuQuotaV1.trim());
    const period = Number(raw.cpuPeriodV1.trim());
    if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
      cpus = Number((quota / period).toFixed(3));
    }
  }

  if (usedV1) {
    return { memoryMb, cpus, source: "cgroup-v1" };
  }

  return { memoryMb: null, cpus: null, source: "none" };
}

function tryReadText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

export function readCgroupLimits(): AppliedLimits {
  if (process.platform !== "linux") {
    return { memoryMb: null, cpus: null, source: "none" };
  }

  return parseCgroupLimits({
    memoryMaxV2: tryReadText("/sys/fs/cgroup/memory.max"),
    cpuMaxV2: tryReadText("/sys/fs/cgroup/cpu.max"),
    memoryLimitV1: tryReadText("/sys/fs/cgroup/memory/memory.limit_in_bytes"),
    cpuQuotaV1: tryReadText("/sys/fs/cgroup/cpu/cpu.cfs_quota_us"),
    cpuPeriodV1: tryReadText("/sys/fs/cgroup/cpu/cpu.cfs_period_us"),
  });
}
