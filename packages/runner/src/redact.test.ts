import { describe, expect, it } from "vitest";
import {
  minimizeHarObject,
  parseHeaderOriginsEnv,
  parseHeadersEnv,
  redactHarObject,
  redactQueryParams,
  redactSecretsText,
  shouldApplyHeadersToUrl,
} from "./redact.js";
import { createCdpTransferTracker } from "./collect/nodeMetrics.js";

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

  it("M19: redacts cookie values even when NOT present in secretValues", () => {
    const har = {
      log: {
        entries: [
          {
            request: {
              url: "https://app.example.com/",
              headers: [],
              cookies: [{ name: "sid", value: "OPAQUE_COOKIE_999" }],
            },
            response: {
              status: 200,
              _transferSize: 100,
              headers: [],
              cookies: [{ name: "resp_sid", value: "OPAQUE_RESP_COOKIE_888" }],
            },
          },
        ],
      },
    };
    const redacted = redactHarObject(har, [], []);
    expect(redacted.log.entries[0]!.request.cookies[0]!.value).toBe("[REDACTED]");
    expect(redacted.log.entries[0]!.response.cookies[0]!.value).toBe("[REDACTED]");
    expect(JSON.stringify(redacted)).not.toContain("OPAQUE_COOKIE_999");
    expect(JSON.stringify(redacted)).not.toContain("OPAQUE_RESP_COOKIE_888");
  });

  it("SEC-02: minimizes HAR to metadata schema, dropping headers, cookies, postData, content text, and redirectURL queries", () => {
    const har = {
      log: {
        version: "1.2",
        creator: { name: "Playwright", version: "1.65.2" },
        entries: [
          {
            startedDateTime: "2026-12-30T00:00:00.000Z",
            time: 42,
            _resourceType: "document",
            request: {
              method: "POST",
              url: "https://app.example.com/login?token=REQ_Q_CANARY&page=1",
              headers: [{ name: "X-Unlisted-Req", value: "UNLISTED_REQ_CANARY" }],
              cookies: [{ name: "sid", value: "REQ_COOKIE_CANARY" }],
              queryString: [{ name: "token", value: "REQ_Q_CANARY" }],
              postData: { mimeType: "application/json", text: '{"pw":"POST_BODY_CANARY"}' },
              headersSize: 120,
              bodySize: 25,
            },
            response: {
              status: 302,
              statusText: "Found",
              httpVersion: "HTTP/2.0",
              redirectURL: "https://app.example.com/after?session=REDIR_CANARY&ok=1",
              _transferSize: 4321,
              headersSize: 200,
              bodySize: 4121,
              headers: [
                { name: "X-Debug-Echo", value: "UNLISTED_RESP_HDR_CANARY" },
                { name: "Set-Cookie", value: "s=SET_COOKIE_CANARY; HttpOnly" },
                { name: "Content-Type", value: "text/html; charset=utf-8" },
              ],
              cookies: [{ name: "s", value: "RESP_COOKIE_CANARY" }],
              content: {
                size: 4121,
                mimeType: "text/html; charset=utf-8",
                text: "<html><title>RESP_BODY_CANARY</title></html>",
              },
            },
            timings: { send: 1, wait: 30, receive: 11 },
          },
        ],
      },
    };

    const minimal = minimizeHarObject(har);
    const serialized = JSON.stringify(minimal);
    for (const canary of [
      "UNLISTED_REQ_CANARY",
      "REQ_COOKIE_CANARY",
      "POST_BODY_CANARY",
      "REDIR_CANARY",
      "UNLISTED_RESP_HDR_CANARY",
      "SET_COOKIE_CANARY",
      "RESP_COOKIE_CANARY",
      "RESP_BODY_CANARY",
      "REQ_Q_CANARY",
    ]) {
      expect(serialized, `canary ${canary} must be dropped`).not.toContain(canary);
    }

    const e = minimal.log.entries[0]!;
    expect(e.request.method).toBe("POST");
    expect(e.response.status).toBe(302);
    expect(e._resourceType).toBe("document");
    expect(e.response._transferSize).toBe(4321);
    expect(e.response.headersSize).toBe(200);
    expect(e.response.bodySize).toBe(4121);
    expect(e.response.content.mimeType).toBe("text/html; charset=utf-8");
    expect(e.timings).toEqual({ send: 1, wait: 30, receive: 11 });
    expect("headers" in e.request).toBe(false);
    expect("cookies" in e.request).toBe(false);
    expect("postData" in e.request).toBe(false);
    expect("headers" in e.response).toBe(false);
    expect("cookies" in e.response).toBe(false);
    expect("text" in e.response.content).toBe(false);
    // redirectURL preserves path without leaking query string.
    expect(e.response.redirectURL).toBe("https://app.example.com/after");
  });

  it("COR-05: createCdpTransferTracker drops seen request IDs on loadingFailed", () => {
    const tracker = createCdpTransferTracker();
    tracker.onRequestWillBeSent({
      requestId: "req-fail-1",
      request: { url: "https://example.com/abort.js" },
    });
    tracker.onLoadingFailed?.({ requestId: "req-fail-1" });
    tracker.onLoadingFinished({ requestId: "req-fail-1", encodedDataLength: 9999 });
    expect(tracker.getStats().totalEncodedBytes).toBe(0);
    expect(tracker.getStats().ignoredUnmatchedCount).toBe(1);
  });
});
