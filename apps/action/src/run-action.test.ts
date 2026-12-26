import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OctokitLike } from "./comment.js";
import {
  parseActionInputs,
  runActionOrchestrator,
  type SpawnFn,
} from "./run-action.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("parseActionInputs", () => {
  it("rejects file:, data:, javascript: URLs and mixed url/dir modes", () => {
    for (const bad of [
      "file:///etc/passwd",
      "data:text/html,<h1>hi</h1>",
      "javascript:alert(1)",
    ]) {
      expect(() =>
        parseActionInputs({
          INPUT_BASE_URL: bad,
          INPUT_HEAD_URL: "https://example.com/",
          INPUT_PRESET: "tier3-patchy-4g",
        })
      ).toThrow(/http:\/\/ or https:\/\//);
    }

    expect(() =>
      parseActionInputs({
        INPUT_BASE_URL: "https://a.example/",
        INPUT_HEAD_URL: "https://b.example/",
        INPUT_BASE_DIR: "./base",
        INPUT_HEAD_DIR: "./head",
        INPUT_PRESET: "tier3-patchy-4g",
      })
    ).toThrow(/mutually exclusive/);
  });

  it("defaults show-urls to true for private repos and false for public repos", () => {
    const priv = parseActionInputs({
      INPUT_BASE_URL: "https://a.example/",
      INPUT_HEAD_URL: "https://b.example/",
      INPUT_PRESET: "tier3-patchy-4g",
      REPO_PRIVATE: "true",
    });
    expect(priv.inputs.showUrls).toBe(true);

    const pub = parseActionInputs({
      INPUT_BASE_URL: "https://a.example/",
      INPUT_HEAD_URL: "https://b.example/",
      INPUT_PRESET: "tier3-patchy-4g",
      REPO_PRIVATE: "false",
    });
    expect(pub.inputs.showUrls).toBe(false);
  });
});

describe("runActionOrchestrator (mock process runner)", () => {
  it("uses argument arrays, masks secrets, never uses --network host, and cleans up on success", async () => {
    const cwd = makeTempDir("vt-act-cwd-");
    const baseDir = join(cwd, "base");
    const headDir = join(cwd, "head");
    const outDir = join(cwd, "out");
    mkdirSync(baseDir, { recursive: true });
    mkdirSync(headDir, { recursive: true });
    writeFileSync(join(baseDir, "index.html"), "<h1>base</h1>");
    writeFileSync(join(headDir, "index.html"), "<h1>head</h1>");

    const sampleCompare = readFileSync(
      resolve(import.meta.dirname, "../fixtures/unchanged.json"),
      "utf8"
    );
    const headerSecret = "SUPER_HEADER_TOKEN_987654";
    const ghToken = "ghp_FAKE_ACTION_TOKEN_123";
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const masked: string[] = [];
    const outputs: Record<string, string> = {};
    const summaries: string[] = [];

    const spawnFn: SpawnFn = async (cmd, args) => {
      calls.push({ cmd, args: [...args] });
      if (cmd === "docker" && args[0] === "run" && args.includes("compare")) {
        writeFileSync(join(outDir, "compare.json"), sampleCompare, "utf8");
      }
      return { status: 0, stdout: "", stderr: "" };
    };

    const octokit: OctokitLike = {
      rest: {
        users: { getAuthenticated: async () => ({ data: { login: "github-actions[bot]" } }) },
        issues: {
          listComments: async () => ({ data: [] }),
          createComment: async () => ({
            data: { id: 77, html_url: "https://github.com/org/repo/pull/1#issuecomment-77" },
          }),
          updateComment: async () => ({ data: { id: 77 } }),
        },
      },
    };

    const res = await runActionOrchestrator({
      env: {
        INPUT_BASE_DIR: baseDir,
        INPUT_HEAD_DIR: headDir,
        INPUT_PRESET_FILE: "fixtures/presets/flake/c1-rate-latency.json",
        INPUT_HEADERS: `X-Stage-Secret: ${headerSecret}`,
        INPUT_GITHUB_TOKEN: ghToken,
        INPUT_PR_NUMBER: "1",
        GITHUB_REPOSITORY: "org/repo",
      },
      cwd,
      actionRoot: resolve(import.meta.dirname, "../../.."),
      outDir,
      spawnFn,
      octokitFactory: () => octokit,
      maskSecret: (v) => masked.push(v),
      writeSummary: (md) => summaries.push(md),
      setOutput: (k, v) => {
        outputs[k] = v;
      },
      logger: () => {},
      runId: "test1",
    });

    expect(res.exitCode).toBe(0);
    expect(res.verdict).toBe("UNCHANGED");
    expect(res.commentUrl).toBe("https://github.com/org/repo/pull/1#issuecomment-77");
    expect(outputs["verdict"]).toBe("UNCHANGED");
    expect(masked).toContain(headerSecret);
    expect(masked).toContain(ghToken);

    // Zero secret values in any CLI args.
    const allArgs = calls.map((c) => `${c.cmd} ${c.args.join(" ")}`).join("\n");
    expect(allArgs).not.toContain(headerSecret);
    expect(allArgs).not.toContain(ghToken);
    expect(allArgs).not.toContain("--network host");
    expect(allArgs).toContain("--env-file");
    expect(allArgs).toContain("--cap-drop ALL");
    expect(allArgs).toContain("--cap-add NET_ADMIN");
    expect(allArgs).toContain("--security-opt no-new-privileges");

    // Cleanup ran in finally: runner, probe, base, head removed + network removed.
    expect(calls.some((c) => c.cmd === "docker" && c.args[0] === "rm" && c.args.includes("vitaltest-runner-test1"))).toBe(true);
    expect(calls.some((c) => c.cmd === "docker" && c.args[0] === "rm" && c.args.includes("vitaltest-probe-test1"))).toBe(true);
    expect(calls.some((c) => c.cmd === "docker" && c.args[0] === "rm" && c.args.includes("vitaltest-base-test1"))).toBe(true);
    expect(calls.some((c) => c.cmd === "docker" && c.args[0] === "rm" && c.args.includes("vitaltest-head-test1"))).toBe(true);
    expect(calls.some((c) => c.cmd === "docker" && c.args[0] === "network" && c.args[1] === "rm")).toBe(true);
    expect(allArgs).toContain("VITALTEST_PROBE_URL=http://probe:8080/__vitaltest/probe.bin");
    expect(summaries[0]).toContain("<!-- vitaltest-pr-report -->");
    expect(summaries.join("\n")).toContain("<summary>Phase timings</summary>");
  });

  it("cleans up on failure, posts neutral redacted error comment, and exits 0", async () => {
    const cwd = makeTempDir("vt-act-fail-");
    const outDir = join(cwd, "out");
    const calls: string[] = [];
    const postedBodies: string[] = [];

    const spawnFn: SpawnFn = async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "docker" && args[0] === "run" && args.includes("compare")) {
        return { status: 1, stdout: "", stderr: "boom with secret=LEAKME" };
      }
      return { status: 0, stdout: "", stderr: "" };
    };

    const octokit: OctokitLike = {
      rest: {
        users: { getAuthenticated: async () => ({ data: { login: "github-actions[bot]" } }) },
        issues: {
          listComments: async () => ({ data: [] }),
          createComment: async ({ body }) => {
            postedBodies.push(body);
            return { data: { id: 1 } };
          },
          updateComment: async () => ({ data: { id: 1 } }),
        },
      },
    };

    const res = await runActionOrchestrator({
      env: {
        INPUT_BASE_URL: "https://base.example/",
        INPUT_HEAD_URL: "https://head.example/",
        INPUT_PRESET_FILE: "fixtures/presets/flake/c1-rate-latency.json",
        INPUT_GITHUB_TOKEN: "tok_123",
        INPUT_PR_NUMBER: "5",
        GITHUB_REPOSITORY: "org/repo",
      },
      cwd,
      actionRoot: resolve(import.meta.dirname, "../../.."),
      outDir,
      spawnFn,
      octokitFactory: () => octokit,
      maskSecret: () => {},
      writeSummary: () => {},
      setOutput: () => {},
      logger: () => {},
      runId: "fail1",
    });

    expect(res.exitCode).toBe(0);
    expect(res.verdict).toBe("ERROR");
    expect(postedBodies[0]).toContain("VitalTest could not run:");
    expect(postedBodies[0]).not.toContain("LEAKME");
    expect(calls.some((c) => c.includes("docker network rm vitaltest-fail1"))).toBe(true);
    expect(calls.some((c) => c.includes("docker rm -f vitaltest-runner-fail1"))).toBe(true);
  });

  it("falls back to job summary with a one-line note on 403 fork PR error", async () => {
    const cwd = makeTempDir("vt-act-403-");
    const outDir = join(cwd, "out");
    const sampleCompare = readFileSync(
      resolve(import.meta.dirname, "../fixtures/unchanged.json"),
      "utf8"
    );
    const summaries: string[] = [];

    const spawnFn: SpawnFn = async (cmd, args) => {
      if (cmd === "docker" && args[0] === "run" && args.includes("compare")) {
        writeFileSync(join(outDir, "compare.json"), sampleCompare, "utf8");
      }
      return { status: 0, stdout: "", stderr: "" };
    };

    const octokit: OctokitLike = {
      rest: {
        users: {
          getAuthenticated: async () => {
            throw Object.assign(new Error("forbidden"), { status: 403 });
          },
        },
        issues: {
          listComments: async () => {
            throw Object.assign(new Error("Resource not accessible by integration"), {
              status: 403,
            });
          },
          createComment: async () => {
            throw Object.assign(new Error("Resource not accessible by integration"), {
              status: 403,
            });
          },
          updateComment: async () => ({ data: { id: 1 } }),
        },
      },
    };

    const res = await runActionOrchestrator({
      env: {
        INPUT_BASE_URL: "https://base.example/",
        INPUT_HEAD_URL: "https://head.example/",
        INPUT_PRESET_FILE: "fixtures/presets/flake/c1-rate-latency.json",
        INPUT_GITHUB_TOKEN: "tok_readonly",
        INPUT_PR_NUMBER: "9",
        GITHUB_REPOSITORY: "org/repo",
      },
      cwd,
      actionRoot: resolve(import.meta.dirname, "../../.."),
      outDir,
      spawnFn,
      octokitFactory: () => octokit,
      maskSecret: () => {},
      writeSummary: (md) => summaries.push(md),
      setOutput: () => {},
      logger: () => {},
      runId: "fork403",
    });

    expect(res.exitCode).toBe(0);
    expect(res.commentUrl).toBeNull();
    expect(summaries.join("\n")).toContain("403");
    expect(summaries.join("\n")).toContain("job summary");
  });

  it("formats Zod URL validation failures cleanly in the neutral error comment", async () => {
    const cwd = makeTempDir("vt-act-zod-");
    const outDir = join(cwd, "out");
    const res = await runActionOrchestrator({
      env: {
        INPUT_BASE_URL: "file:///etc/passwd",
        INPUT_HEAD_URL: "https://example.com/",
        INPUT_PRESET_FILE: "fixtures/presets/flake/c1-rate-latency.json",
        VITALTEST_DRY_RUN: "true",
      },
      cwd,
      actionRoot: resolve(import.meta.dirname, "../../.."),
      outDir,
      maskSecret: () => {},
      writeSummary: () => {},
      setOutput: () => {},
      logger: () => {},
      runId: "zod1",
    });
    expect(res.exitCode).toBe(0);
    expect(res.verdict).toBe("ERROR");
    expect(res.markdown).toContain("URL must use http:// or https:// protocol only.");
    expect(res.markdown).not.toContain("VitalTest could not run: [");
  });

  it("posts neutral timeout comment, cleans up, and exits 0 when max-minutes is exceeded (mock clock)", async () => {
    const cwd = makeTempDir("vt-act-timeout-");
    const outDir = join(cwd, "out");
    let fakeNow = 1_000_000;
    const calls: string[] = [];

    const spawnFn: SpawnFn = async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "docker" && args[0] === "run" && args.includes("compare")) {
        // Simulate runner exceeding 5 minutes (300_000 ms).
        fakeNow += 305_000;
        return { status: 143, stdout: "", stderr: "", timedOut: true };
      }
      return { status: 0, stdout: "", stderr: "" };
    };

    const res = await runActionOrchestrator({
      env: {
        INPUT_BASE_URL: "https://base.example/",
        INPUT_HEAD_URL: "https://head.example/",
        INPUT_PRESET_FILE: "fixtures/presets/flake/c1-rate-latency.json",
        INPUT_MAX_MINUTES: "5",
        VITALTEST_DRY_RUN: "true",
      },
      cwd,
      actionRoot: resolve(import.meta.dirname, "../../.."),
      outDir,
      spawnFn,
      nowFn: () => fakeNow,
      maskSecret: () => {},
      writeSummary: () => {},
      setOutput: () => {},
      logger: () => {},
      runId: "timeout1",
    });

    expect(res.exitCode).toBe(0);
    expect(res.verdict).toBe("ERROR");
    expect(res.markdown).toContain("VitalTest could not finish within 5 minutes.");
    expect(calls.some((c) => c.includes("docker rm -f vitaltest-runner-timeout1"))).toBe(true);
    expect(calls.some((c) => c.includes("docker rm -f vitaltest-probe-timeout1"))).toBe(true);
    expect(calls.some((c) => c.includes("docker network rm vitaltest-timeout1"))).toBe(true);
  });

  it("pulls immutable digest in image-mode=pinned and posts neutral comment if pull fails", async () => {
    const actionRoot = makeTempDir("vt-act-pin-");
    const cwd = makeTempDir("vt-act-pin-cwd-");
    const outDir = join(cwd, "out");
    mkdirSync(join(actionRoot, "apps/action"), { recursive: true });
    writeFileSync(
      join(actionRoot, "apps/action/image-digest.json"),
      JSON.stringify({
        image: "ghcr.io/example/vitaltest-runner",
        digest: `sha256:${"b".repeat(64)}`,
        version: "0.1.0",
        builtFromSha: "1234567890abcdef1234567890abcdef12345678",
        createdAt: "2026-12-27T00:00:00Z",
      })
    );

    const calls: string[] = [];
    const spawnFn: SpawnFn = async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "docker" && args[0] === "pull") {
        return { status: 1, stdout: "", stderr: "manifest unknown" };
      }
      return { status: 0, stdout: "", stderr: "" };
    };

    const res = await runActionOrchestrator({
      env: {
        INPUT_BASE_URL: "https://base.example/",
        INPUT_HEAD_URL: "https://head.example/",
        INPUT_PRESET: "tier2-jio-peak",
        INPUT_IMAGE_MODE: "pinned",
        VITALTEST_DRY_RUN: "true",
      },
      cwd,
      actionRoot,
      outDir,
      spawnFn,
      maskSecret: () => {},
      writeSummary: () => {},
      setOutput: () => {},
      logger: () => {},
      runId: "pin1",
    });

    expect(res.exitCode).toBe(0);
    expect(res.verdict).toBe("ERROR");
    expect(res.markdown).toContain("docker pull");
    expect(
      calls.some((c) =>
        c.includes(`docker pull ghcr.io/example/vitaltest-runner@sha256:${"b".repeat(64)}`)
      )
    ).toBe(true);
  });
});
