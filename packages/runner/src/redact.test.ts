import { describe, expect, it } from "vitest";
import {
  parseHeaderOriginsEnv,
  parseHeadersEnv,
  redactHarObject,
  redactQueryParams,
  redactSecretsText,
  shouldApplyHeadersToUrl,
} from "./redact.js";

describe("header parsing & origin scoping", () => {
  it("parses multiline headers and rejects malformed entries", () => {
    expect(
      parseHeadersEnv("Authorization: Bearer abc\nX-Custom-Auth: val:with:colons\n\n")
    ).toEqual({
      Authorization: "Bearer abc",
      "X-Custom-Auth": "val:with:colons",
    });
    expect(() => parseHeadersEnv("missing-colon")).toThrow(/Name: value/);
    expect(() => parseHeadersEnv("Bad Header Name: value")).toThrow(/Invalid HTTP header name/);
  });

  it("defaults allowed origins to base/head only and scopes header application", () => {
    const origins = parseHeaderOriginsEnv(undefined, [
      "https://base.example.com/a",
      "https://head.example.com/b",
    ]);
    expect(shouldApplyHeadersToUrl("https://base.example.com/api", origins)).toBe(true);
    expect(shouldApplyHeadersToUrl("https://head.example.com/img.png", origins)).toBe(true);
    expect(shouldApplyHeadersToUrl("https://third-party.example.com/x", origins)).toBe(false);
    expect(() => parseHeaderOriginsEnv("file:///etc/passwd", [])).toThrow(/http\/https/);
  });
});

describe("HAR and text secret redaction", () => {
  it("redacts sensitive headers, cookies, custom headers, and query params from synthetic HAR", () => {
    const fakeHeaderSecret = "hdr_ULTRA_SECRET_999";
    const fakeCookieSecret = "sess_COOKIE_SECRET_888";
    const fakeCustomSecret = "custom_STAGE_SECRET_777";
    const fakeQuerySecret = "qry_TOKEN_SECRET_666";
    const fakeRedirectSecret = "redir_SIG_SECRET_555";

    const har = {
      log: {
        entries: [
          {
            request: {
              method: "GET",
              url: `https://app.example.com/page?api_key=${fakeQuerySecret}&ok=1`,
              headers: [
                { name: "Authorization", value: `Bearer ${fakeHeaderSecret}` },
                { name: "Cookie", value: `session=${fakeCookieSecret}` },
                { name: "X-Stage-Gate", value: fakeCustomSecret },
                { name: "Proxy-Authorization", value: "Basic secret" },
                { name: "X-Api-Key", value: "ak-123" },
                { name: "X-Auth-Token", value: "at-456" },
                { name: "Accept", value: "text/html" },
              ],
              queryString: [
                { name: "api_key", value: fakeQuerySecret },
                { name: "ok", value: "1" },
              ],
              cookies: [{ name: "session", value: fakeCookieSecret }],
            },
            response: {
              status: 200,
              _transferSize: 12345,
              redirectURL: `https://app.example.com/done?signature=${fakeRedirectSecret}`,
              headers: [
                { name: "Set-Cookie", value: `session=${fakeCookieSecret}; HttpOnly` },
                { name: "Content-Type", value: "text/html" },
              ],
              cookies: [{ name: "session", value: fakeCookieSecret }],
            },
          },
        ],
      },
    };

    const redacted = redactHarObject(
      har,
      ["X-Stage-Gate"],
      [fakeHeaderSecret, fakeCookieSecret, fakeCustomSecret, fakeQuerySecret, fakeRedirectSecret]
    );
    const serialized = JSON.stringify(redacted);

    for (const secret of [
      fakeHeaderSecret,
      fakeCookieSecret,
      fakeCustomSecret,
      fakeQuerySecret,
      fakeRedirectSecret,
      "ak-123",
      "at-456",
      "Basic secret",
    ]) {
      expect(serialized).not.toContain(secret);
    }

    // Harmless fields and numeric _transferSize must be preserved.
    expect(redacted.log.entries[0]!.response._transferSize).toBe(12345);
    expect(redacted.log.entries[0]!.request.url).toContain("ok=1");
    expect(redacted.log.entries[0]!.request.headers.find((h) => h.name === "Accept")?.value).toBe(
      "text/html"
    );
  });

  it("redacts sensitive query parameters and secret strings in logs/errors", () => {
    const u = redactQueryParams(
      "https://example.com/?token=t1&password=pw&auth=a1&sig=s1&keep=yes"
    );
    expect(u).toContain("keep=yes");
    expect(u).not.toContain("t1");
    expect(u).not.toContain("pw");
    expect(u).not.toContain("a1");
    expect(u).not.toContain("s1");

    const txt = redactSecretsText(
      "Failed fetching https://x.example/?secret=abc with custom_SECRET_XYZ",
      ["custom_SECRET_XYZ"]
    );
    expect(txt).not.toContain("abc");
    expect(txt).not.toContain("custom_SECRET_XYZ");
  });
});
