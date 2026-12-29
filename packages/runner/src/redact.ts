import { readFileSync, writeFileSync } from "node:fs";

export const DEFAULT_SENSITIVE_HEADER_NAMES: readonly string[] = [
  "authorization",
  "cookie",
  "set-cookie",
  "proxy-authorization",
  "x-api-key",
  "x-auth-token",
];

export const SENSITIVE_QUERY_KEY_RE =
  /(?:key|token|secret|auth|sig|signature|password)/i;

const REDACTED = "[REDACTED]";

/**
 * Parses multiline `"Name: value"` headers (intended for secret env input).
 * Blank lines are skipped. Rejects invalid header names or CR/LF injection.
 */
export function parseHeadersEnv(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || raw.trim().length === 0) return out;

  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) {
      throw new Error(
        `Invalid header entry on line ${i + 1}: expected "Name: value".`
      );
    }
    const name = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim();
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) {
      throw new Error(`Invalid HTTP header name on line ${i + 1}: "${name}".`);
    }
    if (/[\r\n]/.test(value)) {
      throw new Error(`Invalid HTTP header value on line ${i + 1} for "${name}".`);
    }
    out[name] = value;
  }
  return out;
}

/**
 * Parses comma/whitespace-separated origin list, defaulting strictly to the
 * origins of `fallbackUrls`. Rejects non-http(s) origins.
 */
export function parseHeaderOriginsEnv(
  raw: string | undefined,
  fallbackUrls: readonly (string | null | undefined)[]
): Set<string> {
  const origins = new Set<string>();
  const rawTokens =
    raw && raw.trim().length > 0
      ? raw
          .split(/[\s,]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : fallbackUrls.filter((u): u is string => Boolean(u && u.trim().length > 0));

  for (const token of rawTokens) {
    let parsed: URL;
    try {
      parsed = new URL(token);
    } catch {
      throw new Error(`Invalid header-origins entry: "${token}".`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(
        `Unsupported protocol in header-origins entry "${token}": only http/https allowed.`
      );
    }
    origins.add(parsed.origin);
  }
  return origins;
}

export function shouldApplyHeadersToUrl(
  rawUrl: string,
  allowedOrigins: ReadonlySet<string>
): boolean {
  if (allowedOrigins.size === 0) return false;
  try {
    const parsed = new URL(rawUrl);
    return allowedOrigins.has(parsed.origin);
  } catch {
    return false;
  }
}

export function redactQueryParams(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    let changed = false;
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEY_RE.test(key)) {
        parsed.searchParams.set(key, "REDACTED");
        changed = true;
      }
    }
    return changed ? parsed.toString() : rawUrl;
  } catch {
    return rawUrl.replace(
      /([?&](?:[^=&]*(?:key|token|secret|auth|sig|signature|password)[^=&]*)=)([^&#]*)/gi,
      "$1REDACTED"
    );
  }
}

export function redactSecretsText(
  text: string,
  secretValues: readonly string[] = []
): string {
  let out = text;
  // Sort longest first so shorter substrings do not leave fragments behind.
  const sorted = [...new Set(secretValues.filter((s) => s && s.length > 0))].sort(
    (a, b) => b.length - a.length
  );
  for (const secret of sorted) {
    out = out.split(secret).join(REDACTED);
  }
  out = out.replaceAll(
    /\b(Bearer|token)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
    `$1 ${REDACTED}`
  );
  out = out.replaceAll(
    /(authorization["']?\s*[:=]\s*["']?)[^\r\n"',}]+/gi,
    `$1${REDACTED}`
  );
  out = out.replaceAll(
    /([?&](?:[^=&\s]*(?:key|token|secret|auth|sig|signature|password)[^=&\s]*)=)([^&#\s"'<>)]*)/gi,
    "$1REDACTED"
  );
  return out;
}

/**
 * Loads extra request headers from either `VITALTEST_HEADERS_B64` (single-line
 * base64-encoded JSON object, used by Docker --env-file) or multiline `VITALTEST_HEADERS`.
 */
export function parseHeadersFromEnv(
  env: Record<string, string | undefined>
): Record<string, string> {
  const b64 = env.VITALTEST_HEADERS_B64?.trim();
  if (b64) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
    } catch {
      throw new Error("Invalid VITALTEST_HEADERS_B64 payload.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("VITALTEST_HEADERS_B64 must decode to a JSON object.");
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v !== "string") {
        throw new Error(`Invalid header value type for "${k}".`);
      }
      if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(k) || /[\r\n]/.test(v)) {
        throw new Error(`Invalid HTTP header entry for "${k}".`);
      }
      out[k] = v;
    }
    return out;
  }
  return parseHeadersEnv(env.VITALTEST_HEADERS);
}

interface NameValuePair {
  name?: string;
  value?: string;
  [k: string]: unknown;
}

function buildSensitiveHeaderSet(
  extraHeaderNames: readonly string[] = []
): Set<string> {
  const set = new Set<string>(DEFAULT_SENSITIVE_HEADER_NAMES);
  for (const name of extraHeaderNames) {
    const norm = name.trim().toLowerCase();
    if (norm.length > 0) set.add(norm);
  }
  return set;
}

function redactValueDeep(
  value: unknown,
  sensitiveHeaders: ReadonlySet<string>,
  secretValues: readonly string[]
): unknown {
  if (typeof value === "string") {
    return redactSecretsText(value, secretValues);
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      redactValueDeep(item, sensitiveHeaders, secretValues)
    );
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      copy[k] = redactValueDeep(v, sensitiveHeaders, secretValues);
    }
    return copy;
  }
  return value;
}

/**
 * Pure HAR redactor. Mutates nothing; returns a redacted copy.
 * Redacts:
 * - request/response headers in DEFAULT_SENSITIVE_HEADER_NAMES + extraHeaderNames
 * - all request/response cookies values
 * - sensitive query parameters in request.url, response.redirectURL, and request.queryString
 * - any raw secret string occurrence anywhere in the HAR tree
 * Preserves numeric fields like response._transferSize so HAR transfer reconciliation stays exact.
 */
export function redactHarObject<T>(
  har: T,
  extraHeaderNames: readonly string[] = [],
  secretValues: readonly string[] = []
): T {
  const sensitiveHeaders = buildSensitiveHeaderSet(extraHeaderNames);
  if (!har || typeof har !== "object") return har;

  const clone = structuredClone(har) as {
    log?: {
      entries?: Array<{
        request?: {
          url?: string;
          headers?: NameValuePair[];
          queryString?: NameValuePair[];
          cookies?: NameValuePair[];
          postData?: { text?: string; params?: NameValuePair[] };
          [k: string]: unknown;
        };
        response?: {
          redirectURL?: string;
          headers?: NameValuePair[];
          cookies?: NameValuePair[];
          [k: string]: unknown;
        };
        [k: string]: unknown;
      }>;
    };
  };

  const redactHeaders = (headers?: NameValuePair[]) => {
    if (!Array.isArray(headers)) return;
    for (const h of headers) {
      if (typeof h.name === "string" && sensitiveHeaders.has(h.name.toLowerCase())) {
        h.value = REDACTED;
      } else if (typeof h.value === "string") {
        h.value = redactSecretsText(h.value, secretValues);
      }
    }
  };

  const redactCookies = (cookies?: NameValuePair[]) => {
    if (!Array.isArray(cookies)) return;
    for (const c of cookies) {
      c.value = REDACTED;
    }
  };

  const redactQueryPairs = (pairs?: NameValuePair[]) => {
    if (!Array.isArray(pairs)) return;
    for (const q of pairs) {
      if (typeof q.name === "string" && SENSITIVE_QUERY_KEY_RE.test(q.name)) {
        q.value = REDACTED;
      } else if (typeof q.value === "string") {
        q.value = redactSecretsText(q.value, secretValues);
      }
    }
  };

  if (Array.isArray(clone.log?.entries)) {
    for (const entry of clone.log.entries) {
      if (entry.request) {
        if (typeof entry.request.url === "string") {
          entry.request.url = redactSecretsText(
            redactQueryParams(entry.request.url),
            secretValues
          );
        }
        redactHeaders(entry.request.headers);
        redactQueryPairs(entry.request.queryString);
        redactCookies(entry.request.cookies);
        if (entry.request.postData) {
          if (typeof entry.request.postData.text === "string") {
            entry.request.postData.text = redactSecretsText(
              entry.request.postData.text,
              secretValues
            );
          }
          redactQueryPairs(entry.request.postData.params);
        }
      }
      if (entry.response) {
        if (typeof entry.response.redirectURL === "string") {
          entry.response.redirectURL = redactSecretsText(
            redactQueryParams(entry.response.redirectURL),
            secretValues
          );
        }
        redactHeaders(entry.response.headers);
        redactCookies(entry.response.cookies);
      }
    }
  }

  return redactValueDeep(clone, sensitiveHeaders, secretValues) as T;
}

/**
 * Minimizes a Playwright HAR object to a strict metadata schema (SEC-02).
 * Keeps ONLY:
 * - request: method, url (sensitive query params redacted)
 * - response: status, _transferSize, headersSize, bodySize, content.mimeType,
 *   redirectURL (query string dropped completely)
 * - _resourceType, startedDateTime, time, timings
 * Drops ALL request/response headers, cookies, postData, content text, and queryString arrays.
 */
export function minimizeHarObject<T>(har: T): T {
  if (!har || typeof har !== "object") return har;
  const input = har as {
    log?: {
      version?: string;
      creator?: unknown;
      pages?: unknown;
      entries?: Array<{
        startedDateTime?: string;
        time?: number;
        _resourceType?: string;
        timings?: Record<string, unknown>;
        request?: {
          method?: string;
          url?: string;
        };
        response?: {
          status?: number;
          _transferSize?: number;
          headersSize?: number;
          bodySize?: number;
          redirectURL?: string;
          content?: {
            size?: number;
            mimeType?: string;
          };
        };
      }>;
    };
  };

  const entries = Array.isArray(input.log?.entries)
    ? input.log.entries.map((entry) => {
        let redirectUrl: string | undefined;
        if (typeof entry.response?.redirectURL === "string" && entry.response.redirectURL.length > 0) {
          try {
            const parsed = new URL(entry.response.redirectURL);
            redirectUrl = `${parsed.origin}${parsed.pathname}`;
          } catch {
            redirectUrl = entry.response.redirectURL.split(/[?#]/)[0] ?? "";
          }
        }
        const safeUrl =
          typeof entry.request?.url === "string"
            ? redactQueryParams(entry.request.url)
            : "";

        return {
          ...(typeof entry.startedDateTime === "string"
            ? { startedDateTime: entry.startedDateTime }
            : {}),
          ...(typeof entry.time === "number" ? { time: entry.time } : {}),
          ...(typeof entry._resourceType === "string"
            ? { _resourceType: entry._resourceType }
            : {}),
          request: {
            ...(typeof entry.request?.method === "string"
              ? { method: entry.request.method }
              : {}),
            url: safeUrl,
          },
          response: {
            ...(typeof entry.response?.status === "number"
              ? { status: entry.response.status }
              : {}),
            ...(typeof entry.response?._transferSize === "number"
              ? { _transferSize: entry.response._transferSize }
              : {}),
            ...(typeof entry.response?.headersSize === "number"
              ? { headersSize: entry.response.headersSize }
              : {}),
            ...(typeof entry.response?.bodySize === "number"
              ? { bodySize: entry.response.bodySize }
              : {}),
            ...(redirectUrl !== undefined ? { redirectURL: redirectUrl } : {}),
            ...(entry.response?.content
              ? {
                  content: {
                    ...(typeof entry.response.content.size === "number"
                      ? { size: entry.response.content.size }
                      : {}),
                    ...(typeof entry.response.content.mimeType === "string"
                      ? { mimeType: entry.response.content.mimeType }
                      : {}),
                  },
                }
              : {}),
          },
          ...(entry.timings && typeof entry.timings === "object"
            ? { timings: entry.timings }
            : {}),
        };
      })
    : [];

  return {
    log: {
      ...(typeof input.log?.version === "string" ? { version: input.log.version } : {}),
      ...(input.log?.creator !== undefined ? { creator: input.log.creator } : {}),
      entries,
    },
  } as T;
}

/**
 * Minimizes AND redacts a HAR file in place immediately after browser context closes,
 * before reconciliation, copy to invalid/, or artifact upload.
 */
export function redactHarFileInPlace(
  harPath: string,
  extraHeaderNames: readonly string[] = [],
  secretValues: readonly string[] = []
): void {
  let raw: string;
  try {
    raw = readFileSync(harPath, "utf8");
  } catch {
    return;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    const minimized = minimizeHarObject(parsed);
    const redacted = redactHarObject(minimized, extraHeaderNames, secretValues);
    writeFileSync(harPath, JSON.stringify(redacted), "utf8");
  } catch {
    // Even if malformed JSON, scrub raw secret strings so nothing leaks.
    writeFileSync(harPath, redactSecretsText(raw, secretValues), "utf8");
  }
}
