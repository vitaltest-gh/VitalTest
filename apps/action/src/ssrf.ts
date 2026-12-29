import { lookup } from "node:dns/promises";
import { isIPv4, isIPv6 } from "node:net";

export interface DnsAddressRecord {
  address: string;
  family: number;
}

export type DnsLookupAllFn = (hostname: string) => Promise<DnsAddressRecord[]>;

export const BLOCKED_METADATA_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.internal",
  "metadata.aws.internal",
  "localhost",
  "localhost.localdomain",
]);

export function normalizeHostname(rawHostname: string): string {
  return rawHostname
    .trim()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
}

export function isBlockedMetadataHostname(rawHostname: string): boolean {
  const host = normalizeHostname(rawHostname);
  if (!host) return true;
  if (BLOCKED_METADATA_HOSTNAMES.has(host)) return true;
  if (host.endsWith(".localhost")) return true;
  return false;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isBlockedIpv4Octets(a: number, b: number, _c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 unspecified / "this network"
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a >= 224) return true; // multicast (224/4) & reserved (240/4)
  return false;
}

function expandIpv6Groups(rawIp: string): number[] | null {
  let ip = rawIp.trim().toLowerCase();
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx >= 0) {
    ip = ip.slice(0, zoneIdx);
  }
  // Convert trailing dotted-quad IPv4 portion (e.g. ::ffff:169.254.169.254) to two hex groups.
  const lastColon = ip.lastIndexOf(":");
  if (lastColon >= 0 && ip.includes(".")) {
    const tail = ip.slice(lastColon + 1);
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const g1 = ((octets[0] << 8) | octets[1]).toString(16);
    const g2 = ((octets[2] << 8) | octets[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${g1}:${g2}`;
  }

  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;

  const full =
    halves.length === 2
      ? [...left, ...Array<string>(missing).fill("0"), ...right]
      : left;
  if (full.length !== 8) return null;

  const groups: number[] = [];
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(Number.parseInt(g, 16));
  }
  return groups;
}

export function isBlockedIp(rawIp: string): boolean {
  const cleaned = normalizeHostname(rawIp);
  if (!cleaned) return true;

  if (isIPv4(cleaned)) {
    const octets = parseIpv4Octets(cleaned);
    return octets ? isBlockedIpv4Octets(...octets) : true;
  }

  const zoneStripped = cleaned.includes("%")
    ? cleaned.slice(0, cleaned.indexOf("%"))
    : cleaned;
  if (isIPv6(zoneStripped)) {
    const g = expandIpv6Groups(cleaned);
    if (!g) return true;
    const allZero = g.slice(0, 7).every((x) => x === 0);
    // Unspecified (::) or loopback (::1)
    if (allZero && (g[7] === 0 || g[7] === 1)) return true;
    // IPv4-mapped IPv6 (::ffff:0:0/96)
    if (
      g[0] === 0 &&
      g[1] === 0 &&
      g[2] === 0 &&
      g[3] === 0 &&
      g[4] === 0 &&
      g[5] === 0xffff
    ) {
      const a = (g[6]! >> 8) & 0xff;
      const b = g[6]! & 0xff;
      const c = (g[7]! >> 8) & 0xff;
      const d = g[7]! & 0xff;
      return isBlockedIpv4Octets(a, b, c, d);
    }
    // Unique local fc00::/7
    if ((g[0]! & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10
    if ((g[0]! & 0xffc0) === 0xfe80) return true;
    // Multicast ff00::/8
    if ((g[0]! & 0xff00) === 0xff00) return true;
    return false;
  }

  return false;
}

const defaultLookupAll: DnsLookupAllFn = async (hostname) => {
  const res = await lookup(hostname, { all: true, verbatim: true });
  return res.map((r) => ({ address: r.address, family: r.family }));
};

/**
 * Validates a target URL against SSRF / private-network / cloud-metadata ranges.
 * Resolves ALL A and AAAA records and rejects if ANY resolved IP is blocked.
 * Note: DNS resolution checks mitigate static/configured private targets, NOT
 * time-of-check/time-of-use DNS rebinding after the check returns.
 */
export async function validateTargetUrlWithDns(
  rawUrl: string,
  options: {
    allowPrivateTargets?: boolean;
    lookupAll?: DnsLookupAllFn;
  } = {}
): Promise<string[]> {
  if (options.allowPrivateTargets) {
    return [];
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid target URL: "${rawUrl}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Blocked target URL "${rawUrl}": only http:// and https:// are allowed.`
    );
  }

  const host = normalizeHostname(parsed.hostname);
  if (isBlockedMetadataHostname(host)) {
    throw new Error(
      `Blocked reserved/metadata target hostname "${host}" (set allow-private-targets: true only if you trust the target and runner).`
    );
  }

  if (isIPv4(host) || isIPv6(host.includes("%") ? host.slice(0, host.indexOf("%")) : host)) {
    if (isBlockedIp(host)) {
      throw new Error(
        `Blocked private/loopback/link-local target IP "${host}" (set allow-private-targets: true to override).`
      );
    }
    return [host];
  }

  const lookupAll = options.lookupAll ?? defaultLookupAll;
  let records: DnsAddressRecord[];
  try {
    records = await lookupAll(host);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to resolve DNS for target hostname "${host}": ${msg}`);
  }
  if (records.length === 0) {
    throw new Error(`Target hostname "${host}" resolved to zero IP addresses.`);
  }

  const resolved: string[] = [];
  for (const record of records) {
    if (isBlockedIp(record.address)) {
      throw new Error(
        `Blocked target "${host}": DNS resolved to private/loopback/link-local/metadata IP ${record.address} (set allow-private-targets: true to override).`
      );
    }
    resolved.push(record.address);
  }
  return resolved;
}
