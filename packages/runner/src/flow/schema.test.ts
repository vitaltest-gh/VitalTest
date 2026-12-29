import { describe, expect, it } from "vitest";
import { FlowSchema, resolveFlowForTarget, urlToFlow } from "./schema.js";

describe("flow schema and resolveFlowForTarget (Step 2.3b matrix)", () => {
  it("resolves relative goto paths against target origin (query, hash, trailing slash, http/https, ports)", () => {
    const flow = FlowSchema.parse({
      name: "rel-flow",
      steps: [
        { type: "goto", url: "/" },
        { type: "goto", url: "/shop?q=shoes#top" },
        { type: "goto", url: "/trailing/" },
        { type: "click", selector: "#btn", measure: "buy" },
      ],
    });

    const httpsRes = resolveFlowForTarget(flow, "https://preview.example");
    expect(httpsRes.warnings).toEqual([]);
    expect(httpsRes.flow.steps[0]).toEqual({
      type: "goto",
      url: "https://preview.example/",
    });
    expect(httpsRes.flow.steps[1]).toEqual({
      type: "goto",
      url: "https://preview.example/shop?q=shoes#top",
    });
    expect(httpsRes.flow.steps[2]).toEqual({
      type: "goto",
      url: "https://preview.example/trailing/",
    });

    const explicitDefaultPort = resolveFlowForTarget(
      flow,
      "https://preview.example:443/app/"
    );
    expect(explicitDefaultPort.flow.steps[0]).toEqual({
      type: "goto",
      url: "https://preview.example/",
    });

    const nonDefaultPort = resolveFlowForTarget(
      flow,
      "http://head:8080/app/"
    );
    expect(nonDefaultPort.flow.steps[1]).toEqual({
      type: "goto",
      url: "http://head:8080/shop?q=shoes#top",
    });
  });

  it("handles path-prefix relative path and IDN hostnames", () => {
    const flow = FlowSchema.parse({
      name: "prefix-idn",
      steps: [{ type: "goto", url: "/app/checkout?step=2#pay" }],
    });
    const res = resolveFlowForTarget(flow, "https://münchen.example");
    expect(res.flow.steps[0]).toEqual({
      type: "goto",
      url: "https://xn--mnchen-3ya.example/app/checkout?step=2#pay",
    });
  });

  it("rewrites matching absolute goto URLs with deprecation warning and clears old port", () => {
    const flow = FlowSchema.parse({
      name: "legacy-abs",
      steps: [
        { type: "goto", url: "http://localhost:8080/shop?a=1#h" },
        { type: "goto", url: "http://localhost:8080/cart/" },
      ],
    });
    const httpsRes = resolveFlowForTarget(flow, "https://preview.example");
    expect(httpsRes.warnings).toHaveLength(1);
    expect(httpsRes.warnings[0]).toContain("deprecated");
    expect(httpsRes.flow.steps[0]).toEqual({
      type: "goto",
      url: "https://preview.example/shop?a=1#h",
    });
    expect(httpsRes.flow.steps[1]).toEqual({
      type: "goto",
      url: "https://preview.example/cart/",
    });

    const portRes = resolveFlowForTarget(flow, "https://preview.example:8443");
    expect(portRes.flow.steps[0]).toEqual({
      type: "goto",
      url: "https://preview.example:8443/shop?a=1#h",
    });
  });

  it("rejects absolute goto steps whose origin differs from the first goto origin, naming the step", () => {
    const flow = FlowSchema.parse({
      name: "bad-cross",
      steps: [
        { type: "goto", url: "http://localhost:8080/" },
        { type: "fill", selector: "#s", value: "x" },
        { type: "goto", url: "https://third-party.example/other" },
      ],
    });
    expect(() => resolveFlowForTarget(flow, "https://preview.example")).toThrow(
      /step 3.*https:\/\/third-party\.example\/other/
    );
  });

  it("rejects embedded userinfo and protocol-relative URLs", () => {
    expect(
      FlowSchema.safeParse({
        name: "u1",
        steps: [{ type: "goto", url: "https://user:pass@example.com/" }],
      }).success
    ).toBe(false);
    expect(
      FlowSchema.safeParse({
        name: "u2",
        steps: [{ type: "goto", url: "//evil.example/path" }],
      }).success
    ).toBe(false);
    expect(() => urlToFlow("https://user:pass@example.com/")).toThrow(/userinfo/);
    expect(() =>
      resolveFlowForTarget(
        FlowSchema.parse({ name: "ok", steps: [{ type: "goto", url: "/" }] }),
        "https://user:pass@example.com/"
      )
    ).toThrow(/userinfo/);
  });
});
