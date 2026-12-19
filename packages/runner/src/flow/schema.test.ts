import { describe, expect, it } from "vitest";
import { FlowSchema, urlToFlow } from "./schema.js";

describe("FlowSchema", () => {
  it("accepts a valid multi-step flow", () => {
    const flow = {
      name: "search-and-add-to-cart",
      steps: [
        { type: "goto", url: "http://localhost:4173/" },
        { type: "fill", selector: "#search", value: "shoes" },
        { type: "click", selector: "#search-btn", measure: "search" },
        { type: "waitForSelector", selector: ".add-to-cart", timeoutMs: 5000 },
        { type: "click", selector: ".add-to-cart", measure: "add-to-cart" },
      ],
    };
    expect(FlowSchema.safeParse(flow).success).toBe(true);
  });

  it("rejects unknown step type", () => {
    const flow = {
      name: "bad-step",
      steps: [{ type: "hover", selector: "#btn" }],
    };
    expect(FlowSchema.safeParse(flow).success).toBe(false);
  });

  it("rejects extra unknown keys at root and on steps", () => {
    const rootExtra = {
      name: "extra-root",
      extra: true,
      steps: [{ type: "goto", url: "http://localhost:4173/" }],
    };
    expect(FlowSchema.safeParse(rootExtra).success).toBe(false);

    const stepExtra = {
      name: "extra-step",
      steps: [{ type: "click", selector: "#btn", unknownKey: 123 }],
    };
    expect(FlowSchema.safeParse(stepExtra).success).toBe(false);
  });

  it("rejects missing required fields", () => {
    const missingName = {
      steps: [{ type: "goto", url: "http://localhost:4173/" }],
    };
    expect(FlowSchema.safeParse(missingName).success).toBe(false);

    const missingValue = {
      name: "missing-fill-value",
      steps: [{ type: "fill", selector: "#search" }],
    };
    expect(FlowSchema.safeParse(missingValue).success).toBe(false);

    const emptySteps = {
      name: "empty",
      steps: [],
    };
    expect(FlowSchema.safeParse(emptySteps).success).toBe(false);
  });

  it("urlToFlow builds a valid one-step goto flow and rejects invalid URLs", () => {
    const flow = urlToFlow("http://localhost:4173/");
    expect(flow.steps).toEqual([{ type: "goto", url: "http://localhost:4173/" }]);
    expect(() => urlToFlow("not-a-url")).toThrow(/Invalid --url/);
    expect(() => urlToFlow("file:///etc/passwd")).toThrow(/Invalid --url/);
  });
});
