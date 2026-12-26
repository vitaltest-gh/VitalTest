import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error ESM .mjs helper without declaration file
import { createStaticServer, resolveSafeStaticPath } from "../bin/static-server.mjs";

describe("static-server path traversal protection & MIME types", () => {
  let rootDir = "";
  let outsideDir = "";
  let server: ReturnType<typeof createStaticServer>;
  let baseUrl = "";

  beforeAll(async () => {
    rootDir = mkdtempSync(join(tmpdir(), "vt-static-root-"));
    outsideDir = mkdtempSync(join(tmpdir(), "vt-static-out-"));
    writeFileSync(join(rootDir, "index.html"), "<h1>ok</h1>", "utf8");
    writeFileSync(join(rootDir, "app.js"), "console.log(1);", "utf8");
    writeFileSync(join(rootDir, "styles.css"), "body{margin:0}", "utf8");
    mkdirSync(join(rootDir, "empty-dir"));
    writeFileSync(join(outsideDir, "secret.txt"), "TOPSECRET", "utf8");
    symlinkSync(join(outsideDir, "secret.txt"), join(rootDir, "escape.txt"));

    server = createStaticServer(rootDir);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(rootDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  it("blocks ../, encoded, double-encoded, backslash, null-byte, and symlink traversal", () => {
    const attacks = [
      "/../secret.txt",
      "/../../etc/passwd",
      "/%2e%2e/secret.txt",
      "/%2e%2e%2fsecret.txt",
      "/%252e%252e%252fsecret.txt",
      "/..\\secret.txt",
      "/index.html%00.png",
      "/escape.txt",
      "/%ZZ",
      "/empty-dir/",
      "/empty-dir",
    ];
    for (const attack of attacks) {
      expect(resolveSafeStaticPath(rootDir, attack), attack).toBeNull();
    }
  });

  it("serves valid assets with correct MIME types, no compression, and 404 on listing/traversal", async () => {
    const html = await fetch(`${baseUrl}/`);
    expect(html.status).toBe(200);
    expect(html.headers.get("content-type")).toContain("text/html");
    expect(html.headers.get("content-encoding")).toBeNull();
    expect(await html.text()).toBe("<h1>ok</h1>");

    const js = await fetch(`${baseUrl}/app.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("application/javascript");

    const css = await fetch(`${baseUrl}/styles.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toContain("text/css");

    const trav = await fetch(`${baseUrl}/%2e%2e%2fetc%2fpasswd`);
    expect(trav.status).toBe(404);

    const listing = await fetch(`${baseUrl}/empty-dir/`);
    expect(listing.status).toBe(404);

    const probeHead = await fetch(`${baseUrl}/__vitaltest/probe.bin`, { method: "HEAD" });
    expect(probeHead.status).toBe(200);
    expect(probeHead.headers.get("content-type")).toBe("application/octet-stream");
    expect(probeHead.headers.get("content-length")).toBe(String(3 * 1024 * 1024));
    expect(probeHead.headers.get("content-encoding")).toBeNull();
  });
});
