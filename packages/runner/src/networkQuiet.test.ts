import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  installNetworkTracker,
  type NetworkRequestLike,
} from "./networkQuiet.js";

function makeReq(
  url: string,
  resourceType: string = "fetch",
  redirectedFrom: NetworkRequestLike | null = null
): NetworkRequestLike {
  return {
    url: () => url,
    resourceType: () => resourceType,
    redirectedFrom: () => redirectedFrom,
  };
}

describe("waitForNetworkQuiet / installNetworkTracker (pure EventEmitter)", () => {
  it("(a) blob in flight forever does not block settling and is recorded in ignoredInFlight", async () => {
    const page = new EventEmitter();
    const tracker = installNetworkTracker(page);
    const blobReq = makeReq("blob:https://example.com/1234", "script");
    page.emit("request", blobReq);

    const res = await tracker.waitForNetworkQuiet({ quietMs: 40, timeoutMs: 500 });
    expect(res.reason).toBe("idle");
    expect(res.inFlightUrls).toEqual([]);
    expect(res.ignoredInFlight).toEqual({ blob: 1 });
    tracker.detach();
  });

  it("(b) real http request in flight blocks until it finishes", async () => {
    const page = new EventEmitter();
    const tracker = installNetworkTracker(page);
    const httpReq = makeReq("https://example.com/data.json", "fetch");
    page.emit("request", httpReq);

    setTimeout(() => page.emit("requestfinished", httpReq), 80);
    const res = await tracker.waitForNetworkQuiet({ quietMs: 40, timeoutMs: 500 });
    expect(res.reason).toBe("idle");
    expect(res.settleMs).toBeGreaterThanOrEqual(110);
    expect(res.inFlightUrls).toEqual([]);
    tracker.detach();
  });

  it("(c) a request starting inside the quiet window resets the timer", async () => {
    const page = new EventEmitter();
    const tracker = installNetworkTracker(page);
    const promise = tracker.waitForNetworkQuiet({ quietMs: 80, timeoutMs: 600 });

    const lateReq = makeReq("https://example.com/late.js", "script");
    setTimeout(() => {
      page.emit("request", lateReq);
      setTimeout(() => page.emit("requestfinished", lateReq), 50);
    }, 40);

    const res = await promise;
    expect(res.reason).toBe("idle");
    expect(res.settleMs).toBeGreaterThanOrEqual(155);
    tracker.detach();
  });

  it("(d) timeout returns reason 'timeout' with in-flight HTTP URLs", async () => {
    const page = new EventEmitter();
    const tracker = installNetworkTracker(page);
    const stuckReq = makeReq("https://example.com/stuck", "xhr");
    const blobReq = makeReq("blob:https://example.com/worker", "script");
    page.emit("request", stuckReq);
    page.emit("request", blobReq);

    const res = await tracker.waitForNetworkQuiet({ quietMs: 30, timeoutMs: 80 });
    expect(res.reason).toBe("timeout");
    expect(res.inFlightUrls).toEqual(["https://example.com/stuck"]);
    expect(res.ignoredInFlight).toEqual({ blob: 1 });
    tracker.detach();
  });

  it("(e) request started BEFORE waitForNetworkQuiet is called is still counted", async () => {
    const page = new EventEmitter();
    const tracker = installNetworkTracker(page);
    const earlyReq = makeReq("https://example.com/early.png", "image");
    page.emit("request", earlyReq);

    // Wait 30ms before even calling waitForNetworkQuiet (simulates during goto/steps).
    await new Promise((r) => setTimeout(r, 30));
    const waitPromise = tracker.waitForNetworkQuiet({ quietMs: 40, timeoutMs: 500 });
    setTimeout(() => page.emit("requestfailed", earlyReq), 70);

    const res = await waitPromise;
    expect(res.reason).toBe("idle");
    expect(res.settleMs).toBeGreaterThanOrEqual(100);
    tracker.detach();
  });

  it("(f) redirect chain replaces previous hop without double counting or leaking", async () => {
    const page = new EventEmitter();
    const tracker = installNetworkTracker(page);
    const hop1 = makeReq("https://example.com/old", "document");
    const hop2 = makeReq("https://example.com/mid", "document", hop1);
    const hop3 = makeReq("https://example.com/final", "document", hop2);

    page.emit("request", hop1);
    page.emit("request", hop2);
    expect(tracker.listInFlight()).toEqual(["https://example.com/mid"]);

    page.emit("request", hop3);
    expect(tracker.listInFlight()).toEqual(["https://example.com/final"]);

    // Finishing only the final hop clears the whole chain cleanly.
    page.emit("requestfinished", hop3);
    const res = await tracker.waitForNetworkQuiet({ quietMs: 30, timeoutMs: 300 });
    expect(res.reason).toBe("idle");
    expect(tracker.listInFlight()).toEqual([]);
    tracker.detach();
  });

  it("(g) eventsource and websocket are ignored while media remains counted", async () => {
    const page = new EventEmitter();
    const tracker = installNetworkTracker(page);
    const sseReq = makeReq("https://example.com/events", "eventsource");
    const wsReq = makeReq("wss://example.com/socket", "websocket");
    const mediaReq = makeReq("https://example.com/seg0.ts", "media");

    page.emit("request", sseReq);
    page.emit("request", wsReq);
    page.emit("request", mediaReq);

    expect(tracker.listInFlight()).toEqual(["https://example.com/seg0.ts"]);
    expect(tracker.getIgnoredInFlightCounts()).toEqual({
      eventsource: 1,
      websocket: 1,
    });

    setTimeout(() => page.emit("requestfinished", mediaReq), 60);
    const res = await tracker.waitForNetworkQuiet({ quietMs: 40, timeoutMs: 500 });
    expect(res.reason).toBe("idle");
    expect(res.settleMs).toBeGreaterThanOrEqual(90);
    expect(res.ignoredInFlight).toEqual({ eventsource: 1, websocket: 1 });
    tracker.detach();
  });
});
