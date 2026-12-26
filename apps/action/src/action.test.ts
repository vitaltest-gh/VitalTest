import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  redactSecrets,
  upsertComment,
  type IssueCommentSummary,
  type OctokitLike,
} from "./comment.js";
import {
  MAX_COMMENT_CHARS,
  renderComment,
  REPORT_MARKER,
  type CompareResultInput,
} from "./render.js";

function loadFixture(name: string): CompareResultInput {
  const path = resolve(import.meta.dirname, "../fixtures", name);
  return JSON.parse(readFileSync(path, "utf8")) as CompareResultInput;
}

function assertHonestyRules(md: string, fixtureName: string) {
  expect(md.split("\n")[0], `${fixtureName}: marker on line 1`).toBe(REPORT_MARKER);
  expect(md.length, `${fixtureName}: under 60,000 chars`).toBeLessThan(MAX_COMMENT_CHARS);
  expect(md, `${fixtureName}: no pass/fail badge`).not.toMatch(
    /shields\.io|\bbadge\b|\bpass\s*\/\s*fail\b|\bstatus:\s*(pass|fail)\b|img\.shields/i
  );
  expect(md, `${fixtureName}: no FAILED wording`).not.toMatch(/\bFAILED\b/);
  expect(md, `${fixtureName}: no alarm emojis/colors`).not.toMatch(/🔴|🚨|#ff0000/i);
  expect(md, `${fixtureName}: collapsed informational block`).toContain(
    "<summary>Informational metrics &amp; LCP diagnostics</summary>"
  );
  expect(md, `${fixtureName}: collapsed how-to-read block`).toContain(
    "<summary>How to read this</summary>"
  );
  expect(md, `${fixtureName}: advisory wording`).toContain("Advisory only");
  expect(md, `${fixtureName}: non-emulation disclaimer`).toContain(
    "thermal throttling"
  );
  expect(md, `${fixtureName}: OEM memory disclaimer`).toContain(
    "OEM memory killers"
  );
  expect(md, `${fixtureName}: runner CPU multiplier disclaimer`).toContain(
    "multiplier on the runner CPU"
  );
}

describe("renderComment honesty rules across 6 golden fixtures", () => {
  it("UNCHANGED (real fixture aa c1 rep-01)", () => {
    const md = renderComment(loadFixture("unchanged.json"));
    assertHonestyRules(md, "unchanged.json");
    expect(md).toContain("## VitalTest: No significant change detected");
    expect(md).toContain(
      "A change smaller than what this page's noise allows cannot be detected."
    );
    expect(md).toContain("shaping=`netem`");
    expect(md).toContain("provenance.verified = false");
  });

  it("UNCONFIRMED (within noise) (real demoblaze rep-01 with Step 1.5e p=0.3939)", () => {
    const md = renderComment(loadFixture("unconfirmed-realpage.json"));
    assertHonestyRules(md, "unconfirmed-realpage.json");
    expect(md).toContain("within this page's noise");
    expect(md).toContain("0.3939");
    expect(md).toContain("Confirm round:** Yes");
  });

  it("REGRESSION (real fixture ab c1 payload rep-01)", () => {
    const md = renderComment(loadFixture("regression-payload.json"));
    assertHonestyRules(md, "regression-payload.json");
    expect(md).toContain("## VitalTest: Possible regression:");
    expect(md).toContain("`lcpMs`");
    expect(md).toContain("`totalTransferredKb`");
    expect(md).toContain("REGRESSION");
  });

  it("IMPROVEMENT (real fixture aa c4 rep-20)", () => {
    const md = renderComment(loadFixture("improvement.json"));
    assertHonestyRules(md, "improvement.json");
    expect(md).toContain("## VitalTest: Improvement detected:");
    expect(md).toContain("`lcpMs`");
  });

  it("INCONCLUSIVE (constructed from unchanged.json copy)", () => {
    const md = renderComment(loadFixture("inconclusive.json"));
    assertHonestyRules(md, "inconclusive.json");
    expect(md).toContain("## VitalTest: Inconclusive: only 5 of 6 passes were valid");
    // Verdict table must NEVER display UNCHANGED in an inconclusive comparison.
    const tablePart = md.split("<details>")[0]!;
    expect(tablePart).not.toContain("UNCHANGED");
    expect(tablePart).toContain("INCONCLUSIVE");
  });

  it("RESILIENCE_ONLY (constructed from unchanged.json copy)", () => {
    const md = renderComment(loadFixture("resilience.json"));
    assertHonestyRules(md, "resilience.json");
    expect(md).toContain("## VitalTest: Resilience profile (no verdicts)");
    expect(md).toContain("Base min / med / max");
    expect(md).toContain("No verdict (resilience)");
    const tablePart = md.split("<details>")[0]!;
    expect(tablePart).not.toMatch(/\bREGRESSION\b|\bIMPROVEMENT\b|\bUNCHANGED\b/);
  });

  it("flags non-netem shaping clearly", () => {
    const fx = loadFixture("unchanged.json");
    fx.environment.shapingMethod = "cdp-emulation";
    fx.environment.shapingFallbackReason = "no NET_ADMIN";
    const md = renderComment(fx);
    expect(md).toContain("not kernel netem");
    expect(md).toContain("no NET_ADMIN");
  });

  it("enforces 60,000 char size guard by truncating informational blocks first", () => {
    const fx = loadFixture("unchanged.json");
    fx.lcpDiagnostics = {
      base: {
        ttfbMs: 100,
        resourceLoadDelayMs: 10,
        resourceLoadDurationMs: 50,
        elementRenderDelayMs: 20,
        distinctElements: 500,
        changedPasses: 1,
        identities: Array.from({ length: 1000 }, (_, i) => `IMG#item-${i}-${"x".repeat(80)}`),
      },
      head: {
        ttfbMs: 100,
        resourceLoadDelayMs: 10,
        resourceLoadDurationMs: 50,
        elementRenderDelayMs: 20,
        distinctElements: 1,
        changedPasses: 0,
        identities: ["IMG#hero"],
      },
    };
    const md = renderComment(fx);
    expect(md.length).toBeLessThanOrEqual(MAX_COMMENT_CHARS);
    expect(md).toContain("truncated to keep this comment under GitHub's 65,536-character limit");
  });
});

function createMockOctokit(initialPages: IssueCommentSummary[][], options?: {
  viewerLogin?: string;
  getAuthStatus?: number;
  writeErrorStatus?: number;
  writeErrorMessage?: string;
}) {
  const store: IssueCommentSummary[] = initialPages.flat().map((c) => ({ ...c }));
  let nextId = Math.max(100, ...store.map((c) => c.id)) + 1;
  const calls: string[] = [];

  const octokit: OctokitLike = {
    rest: {
      users: {
        getAuthenticated: async () => {
          calls.push("users.getAuthenticated");
          if (options?.getAuthStatus) {
            const err = Object.assign(new Error("auth forbidden"), {
              status: options.getAuthStatus,
            });
            throw err;
          }
          return { data: { login: options?.viewerLogin ?? "vitaltest-bot" } };
        },
      },
      issues: {
        listComments: async ({ page = 1 }) => {
          calls.push(`issues.listComments:page=${page}`);
          const pageData = initialPages[page - 1] ?? [];
          return { data: pageData };
        },
        createComment: async ({ body }) => {
          calls.push("issues.createComment");
          if (options?.writeErrorStatus) {
            throw Object.assign(
              new Error(options.writeErrorMessage ?? "write failed"),
              { status: options.writeErrorStatus }
            );
          }
          const created = { id: nextId++, body, user: { login: options?.viewerLogin ?? "vitaltest-bot" } };
          store.push(created);
          if (!initialPages[0]) initialPages[0] = [];
          initialPages[0]!.push(created);
          return { data: { id: created.id } };
        },
        updateComment: async ({ comment_id, body }) => {
          calls.push(`issues.updateComment:${comment_id}`);
          if (options?.writeErrorStatus) {
            throw Object.assign(
              new Error(options.writeErrorMessage ?? "write failed"),
              { status: options.writeErrorStatus }
            );
          }
          const hit = store.find((c) => c.id === comment_id);
          if (hit) hit.body = body;
          return { data: { id: comment_id } };
        },
      },
    },
  };

  return { octokit, store, calls };
}

describe("upsertComment & redactSecrets", () => {
  it("creates once and updates on second call (idempotent)", async () => {
    const mock = createMockOctokit([[]], { viewerLogin: "vitaltest-bot" });
    const logs: string[] = [];

    const first = await upsertComment({
      octokit: mock.octokit,
      owner: "org",
      repo: "app",
      issueNumber: 42,
      body: `${REPORT_MARKER}\nfirst`,
      logger: (l) => logs.push(l),
    });
    expect(first.action).toBe("created");
    expect(mock.store).toHaveLength(1);

    const second = await upsertComment({
      octokit: mock.octokit,
      owner: "org",
      repo: "app",
      issueNumber: 42,
      body: `${REPORT_MARKER}\nsecond`,
      logger: (l) => logs.push(l),
    });
    expect(second.action).toBe("updated");
    expect(second.commentId).toBe(first.commentId);
    expect(mock.store).toHaveLength(1);
    expect(mock.store[0]!.body).toContain("second");
  });

  it("paginates across 2 pages to find own marked comment", async () => {
    const page1: IssueCommentSummary[] = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      body: "ordinary comment",
      user: { login: "alice" },
    }));
    const page2: IssueCommentSummary[] = [
      { id: 250, body: `${REPORT_MARKER}\nold report`, user: { login: "vitaltest-bot" } },
    ];
    const mock = createMockOctokit([page1, page2], { viewerLogin: "vitaltest-bot" });

    const res = await upsertComment({
      octokit: mock.octokit,
      owner: "org",
      repo: "app",
      issueNumber: 7,
      body: `${REPORT_MARKER}\nnew report`,
      logger: () => {},
    });
    expect(res.action).toBe("updated");
    expect(res.commentId).toBe(250);
    expect(mock.calls).toContain("issues.listComments:page=1");
    expect(mock.calls).toContain("issues.listComments:page=2");
  });

  it("never edits a foreign comment containing the marker", async () => {
    const foreign: IssueCommentSummary = {
      id: 99,
      body: `${REPORT_MARKER}\nspoofed by someone else`,
      user: { login: "mallory" },
    };
    const mock = createMockOctokit([[foreign]], { viewerLogin: "vitaltest-bot" });

    const res = await upsertComment({
      octokit: mock.octokit,
      owner: "org",
      repo: "app",
      issueNumber: 9,
      body: `${REPORT_MARKER}\nlegit report`,
      logger: () => {},
    });
    expect(res.action).toBe("created");
    expect(mock.store[0]!.body).toBe(`${REPORT_MARKER}\nspoofed by someone else`);
    expect(mock.calls.some((c) => c.startsWith("issues.updateComment"))).toBe(false);
  });

  it("dryRun prints comment and makes zero API calls", async () => {
    const mock = createMockOctokit([[]], { viewerLogin: "vitaltest-bot" });
    const logs: string[] = [];

    const res = await upsertComment({
      octokit: mock.octokit,
      owner: "org",
      repo: "app",
      issueNumber: 12,
      body: `${REPORT_MARKER}\ndry run body`,
      dryRun: true,
      logger: (l) => logs.push(l),
    });
    expect(res.action).toBe("dry-run");
    expect(mock.calls).toEqual([]);
    expect(logs.join("\n")).toContain("dry run body");
  });

  it("falls back to summary on 403 fork PR write error and redacts secrets everywhere", async () => {
    const secret = "ghp_SUPERSECRET1234567890";
    const mock = createMockOctokit([[]], {
      getAuthStatus: 403,
      writeErrorStatus: 403,
      writeErrorMessage: `Forbidden with token ${secret} and Authorization: Bearer abcd1234efgh`,
    });
    const logs: string[] = [];

    const res = await upsertComment({
      octokit: mock.octokit,
      owner: "org",
      repo: "app",
      issueNumber: 55,
      body: `${REPORT_MARKER}\nreport leaking ${secret}`,
      secrets: [secret],
      logger: (l) => logs.push(l),
    });
    expect(res.action).toBe("fallback-summary");
    expect(res.body).not.toContain(secret);
    expect(res.reason).not.toContain(secret);
    expect(res.reason).not.toContain("abcd1234efgh");
    expect(logs.join("\n")).not.toContain(secret);
    expect(redactSecrets(`token ${secret}`, [secret])).not.toContain(secret);
  });
});
