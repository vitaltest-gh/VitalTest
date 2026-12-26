#!/usr/bin/env node
/**
 * Minimal static HTTP server for VitalTest static-dir comparison mode.
 * - Serves a single root directory with no directory listing and no compression.
 * - Path-traversal-safe (rejects null bytes, invalid encodings, encoded/double-encoded
 *   `..`, backslashes, and symlinks resolving outside root).
 * - Binds 0.0.0.0 by default so sibling Docker containers can reach it on an isolated network.
 */
import { createReadStream, realpathSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".wasm": "application/wasm",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

/**
 * Resolves a request target path strictly inside `rootRealDir`.
 * Returns `null` if traversal, invalid encoding, null byte, symlink escape, or missing file.
 */
export function resolveSafeStaticPath(rootDir, rawRequestUrl) {
  if (typeof rawRequestUrl !== "string" || !rawRequestUrl.startsWith("/")) {
    return null;
  }
  const qIdx = rawRequestUrl.indexOf("?");
  const hIdx = rawRequestUrl.indexOf("#");
  let cut = rawRequestUrl.length;
  if (qIdx !== -1 && qIdx < cut) cut = qIdx;
  if (hIdx !== -1 && hIdx < cut) cut = hIdx;
  const rawPath = rawRequestUrl.slice(0, cut);

  if (rawPath.includes("\0") || rawPath.includes("\\")) {
    return null;
  }

  // Reject encoded path separators, backslashes, or double-encoded traversal up front.
  let decoded = rawPath;
  for (let i = 0; i < 3; i += 1) {
    let next;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return null;
    }
    if (next.includes("\0") || next.includes("\\")) {
      return null;
    }
    const segments = next.split("/");
    if (segments.some((seg) => seg === "..")) {
      return null;
    }
    if (next === decoded) break;
    decoded = next;
  }
  if (/%/i.test(decoded)) {
    // Reject residual percent-encoding after repeated decoding to prevent smuggling.
    return null;
  }

  let rootReal;
  try {
    rootReal = realpathSync(rootDir);
  } catch {
    return null;
  }

  const relative = decoded.replace(/^\/+/, "");
  const candidate = path.resolve(rootReal, relative);
  if (candidate !== rootReal && !candidate.startsWith(`${rootReal}${path.sep}`)) {
    return null;
  }

  let stat;
  try {
    stat = statSync(candidate);
  } catch {
    return null;
  }

  const filePath = stat.isDirectory() ? path.join(candidate, "index.html") : candidate;
  let fileReal;
  let fileStat;
  try {
    fileReal = realpathSync(filePath);
    fileStat = statSync(fileReal);
  } catch {
    return null;
  }
  if (!fileStat.isFile()) {
    return null;
  }
  if (fileReal !== rootReal && !fileReal.startsWith(`${rootReal}${path.sep}`)) {
    return null;
  }
  return fileReal;
}

export const PROBE_PATH = "/__vitaltest/probe.bin";
export const PROBE_BYTES = 3 * 1024 * 1024; // 3 MiB deterministic incompressible binary

let cachedProbeBuffer = null;
function getProbeBuffer() {
  if (cachedProbeBuffer) return cachedProbeBuffer;
  const buf = Buffer.allocUnsafe(PROBE_BYTES);
  // Deterministic LCG bytes (incompressible) matching fixtures/site style.
  let state = 0x2468ace1 >>> 0;
  for (let i = 0; i < PROBE_BYTES; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buf[i] = (state >>> 24) & 0xff;
  }
  cachedProbeBuffer = buf;
  return buf;
}

export function createStaticServer(rootDir) {
  return http.createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }

    const reqUrl = req.url ?? "/";
    const pathnameOnly = reqUrl.split("?")[0]?.split("#")[0] ?? "/";
    if (pathnameOnly === PROBE_PATH) {
      const buf = getProbeBuffer();
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(buf.byteLength),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      res.end(buf);
      return;
    }

    const filePath = resolveSafeStaticPath(rootDir, reqUrl);
    if (!filePath) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    let size;
    try {
      size = statSync(filePath).size;
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": String(size),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });

    if (req.method === "HEAD") {
      res.end();
      return;
    }

    const stream = createReadStream(filePath);
    stream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      }
      res.end();
    });
    stream.pipe(res);
  });
}

function parseArg(args, name, fallback) {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return fallback;
  return args[idx + 1];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const dir = parseArg(args, "--dir", ".");
  const host = parseArg(args, "--host", "0.0.0.0");
  const port = Number.parseInt(parseArg(args, "--port", "8080"), 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`Invalid --port: ${port}`);
    process.exit(1);
  }
  const server = createStaticServer(dir);
  server.listen(port, host, () => {
    const addr = server.address();
    const shownPort = typeof addr === "object" && addr ? addr.port : port;
    console.log(`VitalTest static server listening at http://${host}:${shownPort} (dir=${path.resolve(dir)})`);
  });
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      server.close(() => process.exit(0));
    });
  }
}
