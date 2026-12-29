import { lookup } from "node:dns/promises";
import { isIPv4, isIPv6 } from "node:net";

/**
 * Minimal private/loopback/link-local/CGNAT/metadata IP check used by the runner
 * for post-redirect final-origin DNS warnings and Playwright `response.serverAddr()`
 * warnings (SEC-01 defense in depth).
 */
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

function isBlockedIpv4Octets(a: number, b: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

function expandIpv6Groups(rawIp: string): number[] | null {
  let ip = rawIp.trim().toLowerCase();
  const z = ip.indexOf("%");
  if (z >= 0) ip = ip.slice(0, z);
  const lastColon = ip.lastIndexOf(":");
  if (lastColon >= 0 && ip.includes(".")) {
    const octets = parseIpv4Octets(ip.slice(lastColon + 1));
    if (!octets) return null;
    ip = `${ip.slice(0, lastColon + 1)}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 0)) return null;
  const full = halves.length === 2 ? [...left, ...Array<string>(missing).fill("0"), ...right] : left;
  if (full.length !== 8) return null;
  const groups: number[] = [];
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(Number.parseInt(g, 16));
  }
  return groups;
}

export function isBlockedIp(rawIp: string): boolean {
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!cleaned) return false;
  if (isIPv4(cleaned)) {
    const octets = parseIpv4Octets(cleaned);
    return octets ? isBlockedIpv4Octets(octets[0], octets[1]) : false;
  }
  const zoneStripped = cleaned.includes("%") ? cleaned.slice(0, cleaned.indexOf("%")) : cleaned;
  if (isIPv6(zoneStripped)) {
    const g = expandIpv6Groups(cleaned);
    if (!g) return false;
    if (g.slice(0, 7).every((x) => x === 0) && (g[7] === 0 || g[7] === 1)) return true;
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return isBlockedIpv4Octets((g[6]! >> 8) & 0xff, g[6]! & 0xff);
    }
    if ((g[0]! & 0xfe00) === 0xfc00) return true;
    if ((g[0]! & 0xffc0) === 0xfe80) return true;
    if ((g[0]! & 0xff00) === 0xff00) return true;
  }
  return false;
}

export async function checkOriginBlockedIps(origin: string): Promise<string[]> {
  try {
    const host = new URL(origin).hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    if (!host) return [];
    if (isIPv4(host) || isIPv6(host)) {
      return isBlockedIp(host) ? [host] : [];
    }
    const recs = await lookup(host, { all: true, verbatim: true });
    return recs.map((r) => r.address).filter((ip) => isBlockedIp(ip));
  } catch {
    return [];
  }
}
