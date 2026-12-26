import { readFileSync } from "node:fs";
import { extractUrlScheme, NON_NETWORK_SCHEMES } from "./collect/nodeMetrics.js";
import { computeMedian } from "./compareCore.js";

export const RESOURCE_DIFF_THRESHOLD_BYTES = 1024;
export const RESOURCE_DIFF_MAX_ROWS = 10;

export type ResourceDiffLabel = "new" | "removed" | "larger" | "smaller";

export interface ResourceDiffRow {
  key: string;
  method: string;
  url: string;
  resourceType: string;
  label: ResourceDiffLabel;
  baseMedianBytes: number;
  headMedianBytes: number;
  deltaBytes: number;
  baseMedianKb: number;
  headMedianKb: number;
  deltaKb: number;
}

export interface ResourceDiffResult {
  keyRule: string;
  thresholdKb: number;
  maxRows: number;
  baseValidPasses: number;
  headValidPasses: number;
  rows: ResourceDiffRow[];
}

interface RawHarEntry {
  request?: {
    method?: string;
    url?: string;
  };
  response?: {
    _transferSize?: number;
  };
  _resourceType?: string;
}

interface RawHarFile {
  log?: {
    entries?: RawHarEntry[];
  };
}

/**
 * Builds the grouping key `METHOD origin+path` with query string and fragment dropped.
 * Returns null for non-network schemes (`blob:`, `data:`, `about:`, `file:`, `chrome-extension:`)
 * or malformed URLs.
 */
export function buildResourceKey(
  rawUrl: string,
  method: string = "GET"
): { key: string; method: string; url: string } | null {
  const scheme = extractUrlScheme(rawUrl);
  if (!scheme || NON_NETWORK_SCHEMES.has(scheme)) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl);
    const normMethod = (method || "GET").toUpperCase();
    const normalizedUrl = `${parsed.origin}${parsed.pathname}`;
    return {
      key: `${normMethod} ${normalizedUrl}`,
      method: normMethod,
      url: normalizedUrl,
    };
  } catch {
    return null;
  }
}

export interface ParsedPassResourceMap {
  bytesByKey: Map<string, number>;
  metaByKey: Map<string, { method: string; url: string; resourceType: string }>;
}

/**
 * Parses a single HAR file into per-key summed transfer bytes.
 * Skips non-network schemes and entries without a finite non-negative `_transferSize`.
 */
export function parseHarResourceBytes(harPath: string): ParsedPassResourceMap | null {
  try {
    const raw = JSON.parse(readFileSync(harPath, "utf8")) as RawHarFile;
    if (!Array.isArray(raw.log?.entries)) return null;
    return parseHarEntriesResourceBytes(raw.log.entries);
  } catch {
    return null;
  }
}

/**
 * Pure entry-list parser (used directly by unit tests and `parseHarResourceBytes`).
 */
export function parseHarEntriesResourceBytes(
  entries: readonly RawHarEntry[]
): ParsedPassResourceMap {
  const bytesByKey = new Map<string, number>();
  const metaByKey = new Map<
    string,
    { method: string; url: string; resourceType: string }
  >();

  for (const entry of entries) {
    const rawUrl = typeof entry.request?.url === "string" ? entry.request.url : "";
    const method =
      typeof entry.request?.method === "string" && entry.request.method.length > 0
        ? entry.request.method
        : "GET";
    const keyInfo = buildResourceKey(rawUrl, method);
    if (!keyInfo) continue;

    const transferSize = entry.response?._transferSize;
    if (
      typeof transferSize !== "number" ||
      !Number.isFinite(transferSize) ||
      transferSize < 0
    ) {
      continue;
    }

    bytesByKey.set(
      keyInfo.key,
      (bytesByKey.get(keyInfo.key) ?? 0) + transferSize
    );

    if (!metaByKey.has(keyInfo.key)) {
      const resourceType =
        typeof entry._resourceType === "string" && entry._resourceType.length > 0
          ? entry._resourceType
          : "other";
      metaByKey.set(keyInfo.key, {
        method: keyInfo.method,
        url: keyInfo.url,
        resourceType,
      });
    }
  }

  return { bytesByKey, metaByKey };
}

/**
 * Computes a deterministic resource-level diff over valid passes' resource maps.
 * - Per key and side, computes the MEDIAN transfer bytes across valid passes
 *   (a missing entry in a pass counts as 0).
 * - Filters to `|deltaBytes| >= thresholdBytes` (default 1024 B / 1 KB).
 * - Labels each row `new` | `removed` | `larger` | `smaller`.
 * - Returns up to `maxRows` (default 10) sorted by `|deltaBytes|` desc, then `key` asc.
 */
export function computeResourceDiffFromMaps(params: {
  basePasses: readonly ParsedPassResourceMap[];
  headPasses: readonly ParsedPassResourceMap[];
  thresholdBytes?: number;
  maxRows?: number;
}): ResourceDiffResult {
  const thresholdBytes = params.thresholdBytes ?? RESOURCE_DIFF_THRESHOLD_BYTES;
  const maxRows = params.maxRows ?? RESOURCE_DIFF_MAX_ROWS;
  const allKeys = new Set<string>();
  const metaByKey = new Map<
    string,
    { method: string; url: string; resourceType: string }
  >();

  for (const pass of [...params.basePasses, ...params.headPasses]) {
    for (const key of pass.bytesByKey.keys()) {
      allKeys.add(key);
    }
    for (const [key, meta] of pass.metaByKey.entries()) {
      if (!metaByKey.has(key)) {
        metaByKey.set(key, meta);
      }
    }
  }

  const rows: ResourceDiffRow[] = [];
  for (const key of allKeys) {
    const baseValues = params.basePasses.map((p) => p.bytesByKey.get(key) ?? 0);
    const headValues = params.headPasses.map((p) => p.bytesByKey.get(key) ?? 0);
    const baseMedianBytes = computeMedian(baseValues) ?? 0;
    const headMedianBytes = computeMedian(headValues) ?? 0;
    const deltaBytes = headMedianBytes - baseMedianBytes;

    if (Math.abs(deltaBytes) < thresholdBytes) continue;

    let label: ResourceDiffLabel;
    if (baseMedianBytes === 0 && headMedianBytes > 0) {
      label = "new";
    } else if (headMedianBytes === 0 && baseMedianBytes > 0) {
      label = "removed";
    } else if (deltaBytes > 0) {
      label = "larger";
    } else {
      label = "smaller";
    }

    const meta = metaByKey.get(key)!;
    rows.push({
      key,
      method: meta.method,
      url: meta.url,
      resourceType: meta.resourceType,
      label,
      baseMedianBytes,
      headMedianBytes,
      deltaBytes,
      baseMedianKb: Number((baseMedianBytes / 1024).toFixed(2)),
      headMedianKb: Number((headMedianBytes / 1024).toFixed(2)),
      deltaKb: Number((deltaBytes / 1024).toFixed(2)),
    });
  }

  rows.sort((a, b) => {
    const absDiff = Math.abs(b.deltaBytes) - Math.abs(a.deltaBytes);
    if (absDiff !== 0) return absDiff;
    return a.key.localeCompare(b.key);
  });

  return {
    keyRule: "method + origin + path (query string dropped)",
    thresholdKb: Number((thresholdBytes / 1024).toFixed(2)),
    maxRows,
    baseValidPasses: params.basePasses.length,
    headValidPasses: params.headPasses.length,
    rows: rows.slice(0, maxRows),
  };
}

export function computeResourceDiffFromHarFiles(params: {
  baseHarPaths: readonly string[];
  headHarPaths: readonly string[];
  thresholdBytes?: number;
  maxRows?: number;
}): ResourceDiffResult {
  const basePasses = params.baseHarPaths
    .map((p) => parseHarResourceBytes(p))
    .filter((m): m is ParsedPassResourceMap => m !== null);
  const headPasses = params.headHarPaths
    .map((p) => parseHarResourceBytes(p))
    .filter((m): m is ParsedPassResourceMap => m !== null);

  return computeResourceDiffFromMaps({
    basePasses,
    headPasses,
    thresholdBytes: params.thresholdBytes,
    maxRows: params.maxRows,
  });
}
