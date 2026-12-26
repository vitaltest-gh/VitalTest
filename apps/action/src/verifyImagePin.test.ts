import { describe, expect, it } from "vitest";
import { verifyImagePin } from "./verifyImagePin.js";

const VALID_PIN = JSON.stringify({
  image: "ghcr.io/example/vitaltest-runner",
  digest: `sha256:${"a".repeat(64)}`,
  version: "0.1.0",
  builtFromSha: "1234567890abcdef1234567890abcdef12345678",
  createdAt: "2026-12-27T00:00:00Z",
});

const VALID_INSPECT_STDOUT = JSON.stringify({
  image: {
    config: {
      Labels: {
        "org.opencontainers.image.revision": "1234567890abcdef1234567890abcdef12345678",
      },
    },
  },
});

describe("verifyImagePin (fake git & registry inspector)", () => {
  it("skips cleanly with a notice before the first release (no digest file)", () => {
    const res = verifyImagePin("apps/action/image-digest.json", {
      exists: () => false,
      inspectImage: () => {
        throw new Error("should not be called");
      },
      isAncestorOfHead: () => true,
      isCleanSinceRevision: () => true,
    });
    expect(res.ok).toBe(true);
    expect(res.skipped).toBe(true);
    expect(res.status).toBe("skip-missing");
  });

  it("passes when digest resolves, revision is ancestor of HEAD, and image paths are clean", () => {
    const res = verifyImagePin("apps/action/image-digest.json", {
      exists: () => true,
      readFile: () => VALID_PIN,
      inspectImage: () => ({ status: 0, stdout: VALID_INSPECT_STDOUT, stderr: "" }),
      isAncestorOfHead: () => true,
      isCleanSinceRevision: () => true,
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("ok");
  });

  it("reports 'image is stale: rebuild and re-pin' when docker/packages/lockfile changed since revision", () => {
    const res = verifyImagePin("apps/action/image-digest.json", {
      exists: () => true,
      readFile: () => VALID_PIN,
      inspectImage: () => ({ status: 0, stdout: VALID_INSPECT_STDOUT, stderr: "" }),
      isAncestorOfHead: () => true,
      isCleanSinceRevision: () => false,
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("stale");
    expect(res.message).toContain("image is stale: rebuild and re-pin");
  });

  it("fails when revision is not an ancestor of HEAD or inspect fails", () => {
    const nonAnc = verifyImagePin("apps/action/image-digest.json", {
      exists: () => true,
      readFile: () => VALID_PIN,
      inspectImage: () => ({ status: 0, stdout: VALID_INSPECT_STDOUT, stderr: "" }),
      isAncestorOfHead: () => false,
      isCleanSinceRevision: () => true,
    });
    expect(nonAnc.ok).toBe(false);
    expect(nonAnc.status).toBe("not-ancestor");

    const badInspect = verifyImagePin("apps/action/image-digest.json", {
      exists: () => true,
      readFile: () => VALID_PIN,
      inspectImage: () => ({ status: 1, stdout: "", stderr: "not found" }),
      isAncestorOfHead: () => true,
      isCleanSinceRevision: () => true,
    });
    expect(badInspect.ok).toBe(false);
    expect(badInspect.status).toBe("inspect-failed");
  });
});
