import { describe, expect, it } from "vitest";
import { isOomSuspectedError } from "./run.js";

describe("isOomSuspectedError", () => {
  it("flags crashed pages and OOM-like errors", () => {
    expect(isOomSuspectedError(new Error("anything"), true)).toBe(true);
    expect(isOomSuspectedError(new Error("Target crashed"), false)).toBe(true);
    expect(isOomSuspectedError(new Error("Process exited with SIGKILL"), false)).toBe(true);
    expect(isOomSuspectedError(new Error("exit code 137"), false)).toBe(true);
  });

  it("does not flag ordinary selector or reconciliation errors", () => {
    expect(isOomSuspectedError(new Error("Timeout waiting for #btn"), false)).toBe(false);
    expect(isOomSuspectedError(new Error("Transfer size mismatch"), false)).toBe(false);
  });
});
