import { describe, expect, it } from "vitest";
import {
  isBlockedIp,
  isBlockedMetadataHostname,
  validateTargetUrlWithDns,
  type DnsLookupAllFn,
} from "./ssrf.js";

const makeDns =
  (map: Record<string, Array<{ address: string; family: number }>>): DnsLookupAllFn =>
  async (hostname: string) => {
    const key = hostname.toLowerCase().replace(/\.+$/, "");
    const found = map[key];
    if (!found) {
      throw Object.assign(new Error(`ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
    }
    return found;
  };

describe("SEC-01 target SSRF validation", () => {
  it("classifies loopback, private, link-local, CGNAT, unspecified, and IPv4-mapped IPv6 addresses as blocked", () => {
    const blocked = [
      "127.0.0.1",
      "127.0.0.2",
      "0.0.0.0",
      "10.0.0.1",
      "10.255.255.255",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.0.1",
      "192.168.1.254",
      "169.254.169.254",
      "169.254.0.1",
      "100.64.0.1",
      "100.127.255.255",
      "::1",
      "::",
      "fe80::1",
      "fc00::1",
      "fd12:3456::1",
      "::ffff:169.254.169.254",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.5",
      "::ffff:7f00:1",
      "::ffff:a9fe:a9fe",
    ];
    for (const ip of blocked) {
      expect(isBlockedIp(ip), `expected ${ip} to be blocked`).toBe(true);
    }

    const allowed = [
      "93.184.216.34",
      "1.1.1.1",
      "8.8.8.8",
      "172.15.255.255",
      "172.32.0.1",
      "100.63.255.255",
      "100.128.0.1",
      "2606:2800:220:1:248:1893:25c8:1946",
    ];
    for (const ip of allowed) {
      expect(isBlockedIp(ip), `expected ${ip} to be allowed`).toBe(false);
    }
  });

  it("blocks known cloud metadata hostnames including trailing dots", () => {
    expect(isBlockedMetadataHostname("metadata.google.internal")).toBe(true);
    expect(isBlockedMetadataHostname("metadata.google.internal.")).toBe(true);
    expect(isBlockedMetadataHostname("metadata.goog")).toBe(true);
    expect(isBlockedMetadataHostname("metadata.azure.internal")).toBe(true);
    expect(isBlockedMetadataHostname("localhost")).toBe(true);
    expect(isBlockedMetadataHostname("localhost.")).toBe(true);
    expect(isBlockedMetadataHostname("app.example.com")).toBe(false);
  });

  it("rejects decimal, octal, hex IPv4 forms, trailing dots, and IPv4-mapped IPv6 URLs", async () => {
    const publicDns = makeDns({
      "example.com": [{ address: "93.184.216.34", family: 4 }],
    });
    const badUrls = [
      "http://127.0.0.1/",
      "http://2130706433/",
      "http://0x7f000001/",
      "http://0177.0.0.1/",
      "http://2852039166/", // 169.254.169.254 decimal
      "http://0xa9fea9fe/", // 169.254.169.254 hex
      "http://169.254.169.254./",
      "http://[::1]/",
      "http://[::ffff:169.254.169.254]/",
      "http://[::ffff:7f00:1]/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://metadata.google.internal./",
      "http://metadata.goog/",
      "http://localhost:8080/",
    ];
    for (const url of badUrls) {
      await expect(
        validateTargetUrlWithDns(url, { lookupAll: publicDns }),
        `expected ${url} to be rejected`
      ).rejects.toThrow(/blocked|private|loopback|link-local|metadata|reserved/i);
    }
  });

  it("rejects hostnames when ANY A or AAAA record resolves to a blocked range", async () => {
    const dns = makeDns({
      "mixed.example.com": [
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ],
      "v6local.example.com": [{ address: "fe80::1", family: 6 }],
      "good.example.com": [
        { address: "93.184.216.34", family: 4 },
        { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
      ],
    });

    await expect(
      validateTargetUrlWithDns("https://mixed.example.com/", { lookupAll: dns })
    ).rejects.toThrow(/169\.254\.169\.254/);
    await expect(
      validateTargetUrlWithDns("https://v6local.example.com/", { lookupAll: dns })
    ).rejects.toThrow(/fe80::1/);
    await expect(
      validateTargetUrlWithDns("https://good.example.com/", { lookupAll: dns })
    ).resolves.toEqual(["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]);
  });

  it("allows private targets only when allowPrivateTargets=true", async () => {
    const dns = makeDns({
      "intranet.local": [{ address: "10.0.0.5", family: 4 }],
    });
    await expect(
      validateTargetUrlWithDns("http://intranet.local/", {
        allowPrivateTargets: true,
        lookupAll: dns,
      })
    ).resolves.toEqual([]);
  });
});
