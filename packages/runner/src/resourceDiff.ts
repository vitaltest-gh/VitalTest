import { readFileSync } from "node:fs";
import { extractUrlScheme, NON_NETWORK_SCHEMES } from "./collect/nodeMetrics.js";
import { computeMedian } from "./compareCore.js";

export const RESOURCE_DIFF_THRESHOLD_BYTES = 1024;
export const RESOURCE_DIFF_MAX_ROWS = 10;
export const SAME_SITE_ORIGIN_TOKEN = "(site)";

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
 * Builds the grouping key with query string and fragment dropped.
 * When `documentOrigin` is provided and the request's origin equals it,
 * the origin is normalized to `"(site)"` so base and head first-party assets
 * match across different hosts (e.g. `base:8080` vs `head:8080`, prod vs preview,
 * or `www` vs apex after redirect). Third-party origins stay distinct.
 * Returns null for non-network schemes (`blob:`, `data:`, `about:`, `file:`, `chrome-extension:`)
 * or malformed URLs.
 */
export function buildResourceKey(
  rawUrl: string,
  method: string = "GET",
  documentOrigin?: string | null
): { key: string; method: string; url: string } | null {
  const scheme = extractUrlScheme(rawUrl);
  if (!scheme || NON_NETWORK_SCHEMES.has(scheme)) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl);
    const normMethod = (method || "GET").toUpperCase();
    const isSameSite =
      typeof documentOrigin === "string" &&
      documentOrigin.length > 0 &&
      parsed.origin === documentOrigin;
    const logicalOrigin = isSameSite ? SAME_SITE_ORIGIN_TOKEN : parsed.origin;
    const normalizedUrl = `${logicalOrigin}${parsed.pathname}`;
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
export function parseHarResourceBytes(
  harPath: string,
  documentOrigin?: string | null,
  options?: { isBlockedUrl?: (url: string) => boolean }
): ParsedPassResourceMap | null {
  try {
    const raw = JSON.parse(readFileSync(harPath, "utf8")) as RawHarFile;
    if (!Array.isArray(raw.log?.entries)) return null;
    return parseHarEntriesResourceBytes(raw.log.entries, documentOrigin, options);
  } catch {
    return null;
  }
}

/**
 * Pure entry-list parser (used directly by unit tests and `parseHarResourceBytes`).
 */
export function parseHarEntriesResourceBytes(
  entries: readonly RawHarEntry[],
  documentOrigin?: string | null,
  options?: { isBlockedUrl?: (url: string) => boolean }
): ParsedPassResourceMap {
  const bytesByKey = new Map<string, number>();
  const metaByKey = new Map<
    string,
    { method: string; url: string; resourceType: string }
  >();

  for (const entry of entries) {
    const rawUrl = typeof entry.request?.url === "string" ? entry.request.url : "";
    if (options?.isBlockedUrl?.(rawUrl)) continue;
    const method =
      typeof entry.request?.method === "string" && entry.request.method.length > 0
        ? entry.request.method
        : "GET";
    const keyInfo = buildResourceKey(rawUrl, method, documentOrigin);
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
    keyRule:
      "method + path; the page's own origin is treated as the same site on both sides",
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
  baseDocumentOrigin?: string | null;
  headDocumentOrigin?: string | null;
  baseDocumentOrigins?: readonly (string | null | undefined)[];
  headDocumentOrigins?: readonly (string | null | undefined)[];
  isBlockedUrl?: (url: string) => boolean;
  thresholdBytes?: number;
  maxRows?: number;
}): ResourceDiffResult {
  const basePasses = params.baseHarPaths
    .map((p, i) =>
      parseHarResourceBytes(
        p,
        params.baseDocumentOrigins?.[i] ?? params.baseDocumentOrigin,
        params.isBlockedUrl ? { isBlockedUrl: params.isBlockedUrl } : undefined
      )
    )
    .filter((m): m is ParsedPassResourceMap => m !== null);
  const headPasses = params.headHarPaths
    .map((p, i) =>
      parseHarResourceBytes(
        p,
        params.headDocumentOrigins?.[i] ?? params.headDocumentOrigin,
        params.isBlockedUrl ? { isBlockedUrl: params.isBlockedUrl } : undefined
      )
    )
    .filter((m): m is ParsedPassResourceMap => m !== null);

  return computeResourceDiffFromMaps({
    basePasses,
    headPasses,
    thresholdBytes: params.thresholdBytes,
    maxRows: params.maxRows,
  });
}
