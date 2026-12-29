import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OctokitLike } from "./comment.js";
import {
  DEFAULT_PRESET,
  listBuiltinPresets,
  parseActionInputs,
  resolveFlowPath,
  rewriteFlowForTarget,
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
          INPUT_PRESET: "india-4g-p20",
        })
      ).toThrow(/http:\/\/ or https:\/\//);
    }

    expect(() =>
      parseActionInputs({
        INPUT_BASE_URL: "https://a.example/",
        INPUT_HEAD_URL: "https://b.example/",
        INPUT_BASE_DIR: "./base",
        INPUT_HEAD_DIR: "./head",
        INPUT_PRESET: "india-4g-p20",
      })
    ).toThrow(/mutually exclusive/);
  });

  it("defaults show-urls to true for private repos and false for public repos", () => {
    const priv = parseActionInputs({
      INPUT_BASE_URL: "https://a.example/",
      INPUT_HEAD_URL: "https://b.example/",
      INPUT_PRESET: "india-4g-p20",
      REPO_PRIVATE: "true",
    });
    expect(priv.inputs.showUrls).toBe(true);

    const pub = parseActionInputs({
      INPUT_BASE_URL: "https://a.example/",
      INPUT_HEAD_URL: "https://b.example/",
      INPUT_PRESET: "india-4g-p20",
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
        INPUT_HEADER_ORIGINS: "http://base:8080,http://head:8080",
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
      dnsLookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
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
    expect(res.markdown).toContain("URL must use http:// or https:// protocol only");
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
      dnsLookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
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
        INPUT_PRESET: "india-4g-p20",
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
      dnsLookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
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

  it("defaults preset to india-4g-p20 when neither preset nor preset-file is set, and rejects both", () => {
    const def = parseActionInputs({
      INPUT_BASE_URL: "https://a.example/",
      INPUT_HEAD_URL: "https://b.example/",
    });
    expect(def.inputs.preset).toBe(DEFAULT_PRESET);
    expect(def.inputs.preset).toBe("india-4g-p20");

    const custom = parseActionInputs({
      INPUT_BASE_URL: "https://a.example/",
      INPUT_HEAD_URL: "https://b.example/",
      INPUT_PRESET_FILE: "custom.json",
    });
    expect(custom.inputs.preset).toBeUndefined();
    expect(custom.inputs.presetFile).toBe("custom.json");

    expect(() =>
      parseActionInputs({
        INPUT_BASE_URL: "https://a.example/",
        INPUT_HEAD_URL: "https://b.example/",
        INPUT_PRESET: "india-4g-p20",
        INPUT_PRESET_FILE: "custom.json",
      })
    ).toThrow(/mutually exclusive/);
  });

  it("reports valid built-in preset names in neutral comment for unknown preset", async () => {
    const cwd = makeTempDir("vt-act-badpreset-");
    const outDir = join(cwd, "out");
    const actionRoot = resolve(import.meta.dirname, "../../..");
    const validNames = listBuiltinPresets(actionRoot);
    expect(validNames).toContain("india-4g-p20");

    const res = await runActionOrchestrator({
      env: {
        INPUT_BASE_URL: "https://a.example/",
        INPUT_HEAD_URL: "https://b.example/",
        INPUT_PRESET: "does-not-exist",
        VITALTEST_DRY_RUN: "true",
      },
      cwd,
      actionRoot,
      outDir,
      maskSecret: () => {},
      writeSummary: () => {},
      setOutput: () => {},
      logger: () => {},
      runId: "badpreset",
    });

    expect(res.exitCode).toBe(0);
    expect(res.verdict).toBe("ERROR");
    expect(res.markdown).toContain('Unknown preset "does-not-exist"');
    for (const name of validNames) {
      expect(res.markdown).toContain(name);
    }
  });

  it("resolves flow relative to GITHUB_WORKSPACE and rejects escapes", () => {
    const workspace = makeTempDir("vt-ws-");
    const outside = makeTempDir("vt-out-");
    mkdirSync(join(workspace, "demo/flows"), { recursive: true });
    const insideFlow = join(workspace, "demo/flows/search-add.json");
    const outsideFlow = join(outside, "evil.json");
    writeFileSync(insideFlow, '{"name":"ok","steps":[]}', "utf8");
    writeFileSync(outsideFlow, '{"name":"evil","steps":[]}', "utf8");

    expect(resolveFlowPath("demo/flows/search-add.json", workspace)).toBe(insideFlow);
    expect(() => resolveFlowPath("../evil.json", workspace)).toThrow(/escapes GITHUB_WORKSPACE/);
    expect(() => resolveFlowPath(outsideFlow, workspace)).toThrow(/escapes GITHUB_WORKSPACE/);

    const linkPath = join(workspace, "escape-link.json");
    symlinkSync(outsideFlow, linkPath);
    expect(() => resolveFlowPath("escape-link.json", workspace)).toThrow(/symlink outside GITHUB_WORKSPACE/);
  });

  it("rewrites matching flow goto origins, supports relative paths, and rejects cross-origin/userinfo", () => {
    const raw = JSON.stringify({
      name: "search-add",
      steps: [
        { type: "goto", url: "http://localhost:8080/shop?a=1" },
        { type: "fill", selector: "#search", value: "rice" },
        { type: "goto", url: "http://localhost:8080/cart#top" },
      ],
    });
    const staticRewritten = JSON.parse(rewriteFlowForTarget(raw, "http://head:8080")) as {
      steps: Array<{ type: string; url?: string }>;
    };
    expect(staticRewritten.steps[0]!.url).toBe("http://head:8080/shop?a=1");
    expect(staticRewritten.steps[2]!.url).toBe("http://head:8080/cart#top");

    const httpsDefaultPort = JSON.parse(rewriteFlowForTarget(raw, "https://preview.example")) as {
      steps: Array<{ type: string; url?: string }>;
    };
    expect(httpsDefaultPort.steps[0]!.url).toBe("https://preview.example/shop?a=1");

    const httpDefaultPort = JSON.parse(rewriteFlowForTarget(raw, "http://preview.example")) as {
      steps: Array<{ type: string; url?: string }>;
    };
    expect(httpDefaultPort.steps[0]!.url).toBe("http://preview.example/shop?a=1");

    const explicitPort = JSON.parse(rewriteFlowForTarget(raw, "https://preview.example:8443")) as {
      steps: Array<{ type: string; url?: string }>;
    };
    expect(explicitPort.steps[0]!.url).toBe("https://preview.example:8443/shop?a=1");

    const relFlow = JSON.stringify({
      name: "relative-flow",
      steps: [
        { type: "goto", url: "/pricing?plan=pro#faq" },
        { type: "click", selector: "#cta", measure: "cta" },
      ],
    });
    const relRewritten = JSON.parse(rewriteFlowForTarget(relFlow, "https://münchen.example")) as {
      steps: Array<{ type: string; url?: string }>;
    };
    expect(relRewritten.steps[0]!.url).toBe("https://xn--mnchen-3ya.example/pricing?plan=pro#faq");

    const badCross = JSON.stringify({
      name: "bad-cross",
      steps: [
        { type: "goto", url: "http://localhost:8080/shop?a=1" },
        { type: "goto", url: "https://third-party.example/other" },
      ],
    });
    expect(() => rewriteFlowForTarget(badCross, "https://preview.example")).toThrow(
      /step 2.*https:\/\/third-party\.example\/other/
    );

    expect(() =>
      rewriteFlowForTarget(
        JSON.stringify({ name: "u", steps: [{ type: "goto", url: "https://a:b@example.com/" }] }),
        "https://preview.example"
      )
    ).toThrow(/userinfo/);
  });

  it("does not auto-populate baseRef in URL mode from pull_request.base.sha, and parses block inputs", () => {
    const dir = makeTempDir("vt-event-");
    const eventPath = join(dir, "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          number: 7,
          base: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
          head: { sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
        },
      }),
      "utf8"
    );

    const urlParsed = parseActionInputs({
      INPUT_BASE_URL: "https://prod.example/",
      INPUT_HEAD_URL: "https://preview.example/",
      GITHUB_EVENT_PATH: eventPath,
      INPUT_BLOCK_REQUESTS: "# comment\nhttps://analytics.example/*\n",
      INPUT_BLOCK_DEFAULTS: "false",
    });
    expect(urlParsed.inputs.baseRef).toBeUndefined();
    expect(urlParsed.inputs.headRef).toBe("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    expect(urlParsed.inputs.blockDefaults).toBe(false);
    expect(urlParsed.inputs.blockRequests).toEqual(["https://analytics.example/*"]);

    const explicitBase = parseActionInputs({
      INPUT_BASE_URL: "https://prod.example/",
      INPUT_HEAD_URL: "https://preview.example/",
      GITHUB_EVENT_PATH: eventPath,
      INPUT_BASE_REF: "cccccccccccccccccccccccccccccccccccccccc",
    });
    expect(explicitBase.inputs.baseRef).toBe("cccccccccccccccccccccccccccccccccccccccc");
    expect(explicitBase.inputs.blockDefaults).toBe(true);
  });
});

describe("Step 2.4b orchestrator hardening", () => {
  it("requires header-origins whenever headers is non-empty (no default origins)", () => {
    expect(() =>
      parseActionInputs({
        INPUT_BASE_URL: "https://base.example/",
        INPUT_HEAD_URL: "https://head.example/",
        INPUT_PRESET: "india-4g-p20",
        INPUT_HEADERS: "Authorization: Bearer abc123",
      })
    ).toThrow(/header-origins.*required/i);

    const ok = parseActionInputs({
      INPUT_BASE_URL: "https://base.example/",
      INPUT_HEAD_URL: "https://head.example/",
      INPUT_PRESET: "india-4g-p20",
      INPUT_HEADERS: "Authorization: Bearer abc123",
      INPUT_HEADER_ORIGINS: "https://head.example",
    });
    expect(ok.inputs.headerOrigins).toEqual(["https://head.example"]);
  });

  it("defaults show-titles to false and allow-private-targets to false", () => {
    const parsed = parseActionInputs({
      INPUT_BASE_URL: "https://base.example/",
      INPUT_HEAD_URL: "https://head.example/",
      INPUT_PRESET: "india-4g-p20",
    });
    expect(parsed.inputs.showTitles).toBe(false);
    expect(parsed.inputs.allowPrivateTargets).toBe(false);
  });

  it("SEC-01: rejects metadata/private target URLs before launching Docker containers", async () => {
    const cwd = makeTempDir("vt-act-ssrf-");
    const outDir = join(cwd, "out");
    const dockerCalls: string[] = [];
    const spawnFn: SpawnFn = async (cmd, args) => {
      if (cmd === "docker") dockerCalls.push(args.join(" "));
      return { status: 0, stdout: "", stderr: "" };
    };
    const res = await runActionOrchestrator({
      env: {
        INPUT_BASE_URL: "http://169.254.169.254/latest/meta-data/",
        INPUT_HEAD_URL: "https://example.com/",
        INPUT_PRESET: "india-4g-p20",
        VITALTEST_DRY_RUN: "true",
      },
      cwd,
      actionRoot: resolve(import.meta.dirname, "../../.."),
      outDir,
      spawnFn,
      maskSecret: () => {},
      writeSummary: () => {},
      setOutput: () => {},
      logger: () => {},
      runId: "ssrf1",
    });
    expect(res.exitCode).toBe(0);
    expect(res.verdict).toBe("ERROR");
    expect(res.markdown).toMatch(/blocked|private|link-local|metadata|reserved/i);
    expect(dockerCalls.some((c) => c.startsWith("run "))).toBe(false);
  });

  it("FM-01: keeps comparison verdict and sets comment-status=fallback-summary on 404/429", async () => {
    const cwd = makeTempDir("vt-act-fm01-");
    const outDir = join(cwd, "out");
    const sampleCompare = readFileSync(
      resolve(import.meta.dirname, "../fixtures/unchanged.json"),
      "utf8"
    );
    const outputs: Record<string, string> = {};
    const summaries: string[] = [];
    const spawnFn: SpawnFn = async (cmd, args) => {
      if (cmd === "docker" && args[0] === "run" && args.includes("compare")) {
        writeFileSync(join(outDir, "compare.json"), sampleCompare, "utf8");
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    const octokit: OctokitLike = {
      rest: {
        users: { getAuthenticated: async () => ({ data: { login: "vitaltest-bot" } }) },
        issues: {
          listComments: async () => ({ data: [] }),
          createComment: async () => {
            throw Object.assign(new Error("Not Found"), { status: 404 });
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
        INPUT_GITHUB_TOKEN: "tok_404",
        INPUT_PR_NUMBER: "3",
        GITHUB_REPOSITORY: "org/repo",
      },
      cwd,
      actionRoot: resolve(import.meta.dirname, "../../.."),
      outDir,
      spawnFn,
      octokitFactory: () => octokit,
      maskSecret: () => {},
      writeSummary: (md) => summaries.push(md),
      setOutput: (k, v) => {
        outputs[k] = v;
      },
      logger: () => {},
      runId: "fm01test",
      dnsLookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    expect(res.exitCode).toBe(0);
    expect(res.verdict).toBe("UNCHANGED");
    expect(outputs["verdict"]).toBe("UNCHANGED");
    expect(outputs["comment-status"]).toBe("fallback-summary");
    expect(summaries.join("\n")).toContain("404");
  });

  it("FM-02: adds --rm and vitaltest.run label to all containers/network and sweeps stale (>6h) orphans", async () => {
    const cwd = makeTempDir("vt-act-fm02-");
    const baseDir = join(cwd, "base");
    const headDir = join(cwd, "head");
    const outDir = join(cwd, "out");
    mkdirSync(baseDir, { recursive: true });
    mkdirSync(headDir, { recursive: true });
    writeFileSync(join(baseDir, "index.html"), "<h1>b</h1>");
    writeFileSync(join(headDir, "index.html"), "<h1>h</h1>");
    const sampleCompare = readFileSync(
      resolve(import.meta.dirname, "../fixtures/unchanged.json"),
      "utf8"
    );
    const fixedNow = Date.parse("2026-12-30T12:00:00Z");
    const calls: string[][] = [];
    const spawnFn: SpawnFn = async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === "docker" && args[0] === "ps") {
        return {
          status: 0,
          stdout: "old-cid\t2026-12-30T05:00:00Z\nnew-cid\t2026-12-30T11:00:00Z\n",
          stderr: "",
        };
      }
      if (cmd === "docker" && args[0] === "network" && args[1] === "ls") {
        return { status: 0, stdout: "old-net\t2026-12-30T04:00:00Z\nnew-net\t2026-12-30T11:30:00Z\n", stderr: "" };
      }
      if (cmd === "docker" && args[0] === "run" && args.includes("compare")) {
        writeFileSync(join(outDir, "compare.json"), sampleCompare, "utf8");
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    const res = await runActionOrchestrator({
      env: {
        INPUT_BASE_DIR: baseDir,
        INPUT_HEAD_DIR: headDir,
        INPUT_PRESET_FILE: "fixtures/presets/flake/c1-rate-latency.json",
        VITALTEST_DRY_RUN: "true",
      },
      cwd,
      actionRoot: resolve(import.meta.dirname, "../../.."),
      outDir,
      spawnFn,
      nowFn: () => fixedNow,
      maskSecret: () => {},
      writeSummary: () => {},
      setOutput: () => {},
      logger: () => {},
      runId: "fm02test",
    });
    expect(res.exitCode).toBe(0);
    const runCmds = calls.filter((c) => c[0] === "docker" && c[1] === "run");
    expect(runCmds.length).toBeGreaterThanOrEqual(3);
    for (const c of runCmds) {
      expect(c).toContain("--rm");
      expect(c.join(" ")).toContain("--label vitaltest.run=fm02test");
    }
    const netCreate = calls.find((c) => c[0] === "docker" && c[1] === "network" && c[2] === "create");
    expect(netCreate?.join(" ")).toContain("--label vitaltest.run=fm02test");
    // Swept stale (>6h) container and network, left recent ones alone.
    expect(calls.some((c) => c.join(" ") === "docker rm -f old-cid")).toBe(true);
    expect(calls.some((c) => c.join(" ") === "docker rm -f new-cid")).toBe(false);
    expect(calls.some((c) => c.join(" ") === "docker network rm old-net")).toBe(true);
    expect(calls.some((c) => c.join(" ") === "docker network rm new-net")).toBe(false);
  });
});
