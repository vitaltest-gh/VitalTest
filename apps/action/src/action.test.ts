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
  formatCpuModel,
  MAX_COMMENT_CHARS,
  redactUrlQuery,
  renderComment,
  REPORT_MARKER,
  type CompareResultInput,
} from "./render.js";
import { TRAI_ATTRIBUTION_TEXT } from "./traiAttribution.js";

function loadFixture(name: string): CompareResultInput {
  const path = resolve(import.meta.dirname, "../fixtures", name);
  return JSON.parse(readFileSync(path, "utf8")) as CompareResultInput;
}

function loadGoldenMd(jsonName: string): string {
  const mdName = jsonName.replace(/\.json$/, ".md");
  const path = resolve(import.meta.dirname, "../fixtures", mdName);
  return readFileSync(path, "utf8");
}

function stripDetailsBlocks(md: string): string {
  return md.replace(/<details(?:\s+open)?>[\s\S]*?<\/details>/g, "");
}

function assertHonestyRules(md: string, fixtureName: string) {
  expect(md.split("\n")[0], `${fixtureName}: marker on line 1`).toBe(REPORT_MARKER);
  expect(md.length, `${fixtureName}: under 60,000 chars`).toBeLessThan(MAX_COMMENT_CHARS);
  expect(md, `${fixtureName}: no pass/fail badge`).not.toMatch(
    /shields\.io|\bbadge\b|\bpass\s*\/\s*fail\b|\bstatus:\s*(pass|fail)\b|img\.shields/i
  );
  expect(md, `${fixtureName}: no FAILED wording`).not.toMatch(/\bFAILED\b/);
  expect(md, `${fixtureName}: no alarm emojis/colors`).not.toMatch(/🔴|🚨|#ff0000/i);
  expect(md, `${fixtureName}: no raw 'provenance.verified = false'`).not.toContain(
    "provenance.verified = false"
  );
  expect(md, `${fixtureName}: never says change 'was noise'`).not.toMatch(/\bwas noise\b/i);
  expect(md, `${fixtureName}: no empty 'source: '`).not.toContain("source: )");
  expect(md, `${fixtureName}: collapsed informational block`).toContain(
    "<summary>Informational metrics &amp; LCP diagnostics</summary>"
  );
  expect(md, `${fixtureName}: collapsed how-to-read block`).toContain(
    "<summary>How to read this</summary>"
  );
  expect(md, `${fixtureName}: advisory wording`).toContain("Advisory only");
  expect(md, `${fixtureName}: non-emulation disclaimer`).toContain("thermal throttling");
  expect(md, `${fixtureName}: OEM memory disclaimer`).toContain("OEM memory killers");
  expect(md, `${fixtureName}: runner CPU multiplier disclaimer`).toContain(
    "multiplier on the runner CPU"
  );

  // 1a: technical metric keys must ONLY appear inside collapsed <details> blocks.
  const visible = stripDetailsBlocks(md);
  expect(visible, `${fixtureName}: no technical metric keys outside <details>`).not.toMatch(
    /\b(?:lcpMs|fcpMs|tbtMs|totalTransferredKb|jsHeapPeakMb|longTaskCount|longTaskTotalMs|clickToPaintMs\.)/
  );
}

/**
 * Item 4 consistency check: every metric number printed in the headline
 * (e.g. `+200.4 KB`, `+19.4%`, `+426.0 ms`, `+14.6%`, `+33.0%`) must also appear
 * verbatim in the rendered verdict table.
 */
function assertHeadlineNumbersInTable(md: string, fixtureName: string) {
  const headlineLine =
    md.split("\n").find((line) => line.startsWith("## VitalTest:")) ?? "";
  const tableLines = md
    .split("\n")
    .filter((line) => line.startsWith("|") && !line.startsWith("|---"));
  const tableText = tableLines.join("\n");

  const tokens =
    headlineLine.match(/[+-]\d+(?:\.\d+)?(?:\s*(?:ms|KB|MB|%))?/g) ?? [];
  expect(tokens.length, `${fixtureName}: expected numeric tokens in headline`).toBeGreaterThan(
    0
  );
  for (const token of tokens) {
    expect(
      tableText,
      `${fixtureName}: headline token "${token}" missing from table`
    ).toContain(token);
  }
}

describe("TRAI attribution constant", () => {
  it("matches pipelines/trai/ATTRIBUTION.md verbatim", () => {
    const file = readFileSync(
      resolve(import.meta.dirname, "../../../pipelines/trai/ATTRIBUTION.md"),
      "utf8"
    );
    const match = file.match(/## Attribution Statement\r?\n([^\r\n]+)/);
    expect(match?.[1]).toBeTruthy();
    expect(TRAI_ATTRIBUTION_TEXT).toBe(match![1]!.trim());
  });
});

describe("formatting & redaction helpers", () => {
  it("normalizes ALL-CAPS CPU models without altering mixed-case or model codes", () => {
    expect(formatCpuModel("INTEL(R) XEON(R) PLATINUM 8573C")).toBe(
      "Intel(R) Xeon(R) Platinum 8573C"
    );
    expect(formatCpuModel("AMD EPYC 7763 64-Core Processor")).toBe(
      "AMD EPYC 7763 64-Core Processor"
    );
    expect(formatCpuModel("Intel(R) Xeon(R) 6973P-C")).toBe(
      "Intel(R) Xeon(R) 6973P-C"
    );
  });

  it("redacts sensitive query parameters while preserving harmless ones", () => {
    const url =
      "https://example.com/app?weight=heavy&api_key=abc&access_token=t1&sig=s1&signature=s2&auth=a1&password=pw&client_secret=cs&page=2";
    const redacted = redactUrlQuery(url);
    expect(redacted).toContain("weight=heavy");
    expect(redacted).toContain("page=2");
    for (const secretVal of ["abc", "t1", "s1", "s2", "a1", "pw", "cs"]) {
      expect(redacted).not.toContain(`=${secretVal}`);
    }
    expect(redacted).toContain("api_key=REDACTED");
    expect(redacted).toContain("access_token=REDACTED");
    expect(redacted).toContain("sig=REDACTED");
    expect(redacted).toContain("signature=REDACTED");
    expect(redacted).toContain("auth=REDACTED");
    expect(redacted).toContain("password=REDACTED");
    expect(redacted).toContain("client_secret=REDACTED");
  });
});

describe("renderComment honesty rules & golden files (6 fixtures)", () => {
  it("UNCHANGED (real fixture aa c1 rep-01)", () => {
    const md = renderComment(loadFixture("unchanged.json"));
    assertHonestyRules(md, "unchanged.json");
    expect(md).toContain("## VitalTest: No significant change detected");
    expect(md).toContain("No metric crossed its flag rule.");
    expect(md).toContain("| Flags at |");
    expect(md).toContain(">10% and >50 ms");
    expect(md).toContain(">5% and >5 KB");
    expect(md).toContain(
      "The network numbers in this preset are assumptions or placeholders, not values measured from public data."
    );
    expect(md).toContain("Intel(R) Xeon(R) Platinum 8573C");
    expect(md).toContain("2026-12-26 08:41:04 UTC");
    // Item 7: no confirm round -> p-value column shows "—", never "n/a".
    const tablePart = stripDetailsBlocks(md);
    expect(tablePart).toContain("| — |");
    expect(tablePart).not.toContain("| n/a |");
    expect(md).toBe(loadGoldenMd("unchanged.json"));
  });

  it("UNCONFIRMED (real demoblaze rep-01 with Step 1.5e p=0.3939)", () => {
    const md = renderComment(loadFixture("unconfirmed-realpage.json"));
    assertHonestyRules(md, "unconfirmed-realpage.json");
    expect(md).toContain(
      "## VitalTest: A +33.0% LCP difference was seen, but could not be told apart from this page's run-to-run variation."
    );
    expect(md).toContain("Not distinguishable from noise");
    expect(md).toContain("0.3939");
    expect(md).toContain("Confirm round:** Yes");
    expect(md).toContain("requested `4x`");
    assertHeadlineNumbersInTable(md, "unconfirmed-realpage.json");
    expect(md).toBe(loadGoldenMd("unconfirmed-realpage.json"));
  });

  it("REGRESSION (real fixture ab c1 payload rep-01)", () => {
    const md = renderComment(loadFixture("regression-payload.json"));
    assertHonestyRules(md, "regression-payload.json");
    expect(md).toContain(
      "## VitalTest: Possible regression: Transferred bytes +200.4 KB (+19.4%), LCP +426.0 ms (+14.6%)"
    );
    expect(md).toContain("Possible regression");
    expect(md).toContain("No significant change");
    expect(md).toContain("requested `4x`");
    assertHeadlineNumbersInTable(md, "regression-payload.json");
    expect(md).toBe(loadGoldenMd("regression-payload.json"));
  });

  it("STATIC HERO REGRESSION (real Docker netem + sidecar probe + origin-normalized resourceDiff + LCP attribution)", () => {
    const md = renderComment(loadFixture("static-hero-regression.json"));
    assertHonestyRules(md, "static-hero-regression.json");
    expect(md).toContain("### Where the LCP change comes from");
    expect(md).toContain("the largest contributor");
    expect(md).not.toMatch(/\bcause\b/i);
    expect(md).toContain("<details open>\n<summary>What changed in requests (1)</summary>");
    expect(md).toContain("`GET /hero.bmp` | image | larger");
    expect(md).toContain("flow `page load`");
    expect(md).not.toContain("http://base:8080");
    expect(md).not.toContain("http://head:8080");
    expect(md).not.toContain("http://probe:8080");
    assertHeadlineNumbersInTable(md, "static-hero-regression.json");
    expect(md).toBe(loadGoldenMd("static-hero-regression.json"));
  });

  it("checks every README yaml code block's VitalTest with: keys exist in action.yml", () => {
    const readme = readFileSync(
      resolve(import.meta.dirname, "../../../README.md"),
      "utf8"
    );
    const actionYml = readFileSync(
      resolve(import.meta.dirname, "../action.yml"),
      "utf8"
    );
    const inputsSection = actionYml.split(/^outputs:/m)[0]!.split(/^inputs:/m)[1]!;
    const validKeys = new Set(
      [...inputsSection.matchAll(/^  ([a-z0-9-]+):/gm)].map((m) => m[1]!)
    );
    expect(validKeys.size).toBeGreaterThan(10);

    const yamlBlocks = [...readme.matchAll(/```yaml\r?\n([\s\S]*?)```/g)].map(
      (m) => m[1]!
    );
    expect(yamlBlocks.length).toBeGreaterThan(0);

    let checkedSteps = 0;
    for (const block of yamlBlocks) {
      const lines = block.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        if (/uses:\s*.*VitalTest\/apps\/action/.test(line) || /uses:\s*\.\/apps\/action/.test(line)) {
          checkedSteps += 1;
          const usesIndent = line.search(/\S/);
          for (let j = i + 1; j < lines.length; j += 1) {
            const sub = lines[j]!;
            if (!sub.trim()) continue;
            const subIndent = sub.search(/\S/);
            if (subIndent <= usesIndent) break;
            if (/^\s+with:\s*$/.test(sub)) {
              const withIndent = subIndent;
              for (let k = j + 1; k < lines.length; k += 1) {
                const kv = lines[k]!;
                if (!kv.trim()) continue;
                const kvIndent = kv.search(/\S/);
                if (kvIndent <= withIndent) break;
                const keyMatch = kv.match(/^\s*([a-z0-9-]+):/);
                if (keyMatch) {
                  expect(
                    validKeys.has(keyMatch[1]!),
                    `Unknown README with: key "${keyMatch[1]}"`
                  ).toBe(true);
                }
              }
              break;
            }
          }
        }
      }
    }
    expect(checkedSteps).toBeGreaterThan(0);
  });

  it("IMPROVEMENT (real fixture aa c4 rep-20)", () => {
    const md = renderComment(loadFixture("improvement.json"));
    assertHonestyRules(md, "improvement.json");
    expect(md).toContain("## VitalTest: Improvement detected: LCP -372.0 ms (-11.3%)");
    expect(md).toContain("Possible improvement");
    assertHeadlineNumbersInTable(md, "improvement.json");
    expect(md).toBe(loadGoldenMd("improvement.json"));
  });

  it("INCONCLUSIVE (constructed from unchanged.json copy)", () => {
    const md = renderComment(loadFixture("inconclusive.json"));
    assertHonestyRules(md, "inconclusive.json");
    expect(md).toContain("## VitalTest: Inconclusive: only 5 of 6 passes were valid");
    const visible = stripDetailsBlocks(md);
    expect(visible).not.toContain("UNCHANGED");
    expect(visible).not.toContain("No significant change");
    expect(visible).toContain("| Inconclusive |");
    // 2(b): INCONCLUSIVE rows show n/a for Δ abs and Δ %, while medians remain visible.
    expect(visible).toContain("| LCP | 2936.0 ms | 2916.0 ms | n/a | n/a | Inconclusive |");
    expect(md).toBe(loadGoldenMd("inconclusive.json"));
  });

  it("NO_VERDICT (non-resilience) suppresses Δ columns to n/a while keeping medians", () => {
    const fx = loadFixture("unchanged.json");
    const bytes = fx.metrics.find((m) => m.metric === "totalTransferredKb")!;
    bytes.deltaAbs = 50;
    bytes.deltaPct = 4.8;
    bytes.finalVerdict = "NO_VERDICT";
    const md = renderComment(fx);
    expect(md).toContain(
      "| Transferred bytes | 1033.5 KB | 1033.5 KB | n/a | n/a | No verdict |"
    );
  });

  it("prints unlimited limits label when no cgroup limit is detected", () => {
    const fx = loadFixture("unchanged.json");
    fx.environment.appliedLimits = { memoryMb: null, cpus: null, source: "none" };
    const md = renderComment(fx);
    expect(md).toContain("limits: unlimited (no cgroup limit detected)");
    expect(md).not.toContain("none MB RAM");
  });

  it("redacts every hostname when showUrls=false (context, request-diff, identities, warnings)", () => {
    const fx = loadFixture("regression-payload.json");
    fx.context = {
      baseUrl: "https://secret-base.internal.example/app?token=abc",
      headUrl: "https://secret-head.internal.example/app?sig=xyz",
      baseRef: "111aaaa",
      headRef: "222bbbb",
      flowName: "url:https://secret-head.internal.example/app",
      runUrl: "https://ci.internal.example/org/repo/runs/12",
    };
    fx.resourceDiff = {
      keyRule: "method + origin + path (query string dropped)",
      thresholdKb: 1,
      maxRows: 10,
      baseValidPasses: 6,
      headValidPasses: 6,
      rows: [
        {
          key: "GET https://secret-head.internal.example/assets/hero.bmp",
          method: "GET",
          url: "https://secret-head.internal.example/assets/hero.bmp",
          resourceType: "image",
          label: "larger",
          baseMedianBytes: 1_051_432,
          headMedianBytes: 1_256_632,
          deltaBytes: 205_200,
          baseMedianKb: 1026.79,
          headMedianKb: 1227.18,
          deltaKb: 200.39,
        },
      ],
    };
    fx.lcpDiagnostics = {
      base: {
        ttfbMs: 100,
        resourceLoadDelayMs: 10,
        requestQueueMs: 5,
        resourceLoadDurationMs: 50,
        elementRenderDelayMs: 20,
        distinctElements: 1,
        changedPasses: 0,
        identities: ["IMG#hero-img (https://secret-base.internal.example/assets/hero.bmp?v=1)"],
      },
      head: {
        ttfbMs: 100,
        resourceLoadDelayMs: 10,
        requestQueueMs: 5,
        resourceLoadDurationMs: 80,
        elementRenderDelayMs: 20,
        distinctElements: 1,
        changedPasses: 0,
        identities: ["IMG#hero-img (https://secret-head.internal.example/assets/hero.bmp?v=2)"],
      },
    };
    fx.warnings = [
      ...fx.warnings,
      "Fetch retry on https://secret-head.internal.example/api/slow?k=1",
    ];
    const md = renderComment(fx, { showUrls: false });
    expect(md).toContain("base URL (hidden)");
    expect(md).toContain("head URL (hidden)");
    expect(md).toContain("flow `page load`");
    expect(md).toContain("workflow run (hidden)");
    expect(md).toContain("`GET /assets/hero.bmp`");
    expect(md).toContain("`IMG#hero-img (/assets/hero.bmp)`");
    expect(md).toContain("Request queue");
    expect(md).toContain("HAR timings are **not** guaranteed to agree");
    expect(md).toContain(
      "Grouped by method + path; the page's own origin is treated as the same site on both sides"
    );
    expect(md).not.toContain("secret-base.internal.example");
    expect(md).not.toContain("secret-head.internal.example");
    expect(md).not.toContain("ci.internal.example");
  });

  it("RESILIENCE_ONLY (constructed from unchanged.json copy)", () => {
    const md = renderComment(loadFixture("resilience.json"));
    assertHonestyRules(md, "resilience.json");
    expect(md).toContain("## VitalTest: Resilience profile (no verdicts)");
    expect(md).toContain("Base min / med / max");
    expect(md).toContain("No verdict (resilience)");
    const visible = stripDetailsBlocks(md);
    expect(visible).not.toMatch(/\bREGRESSION\b|\bIMPROVEMENT\b|\bUNCHANGED\b/);
    expect(md).toBe(loadGoldenMd("resilience.json"));
  });

  it("truncates REGRESSION/IMPROVEMENT headline to 3 metrics + 'and N more'", () => {
    const fx = loadFixture("unchanged.json");
    fx.overallVerdict = "REGRESSION";
    for (const m of fx.metrics.filter((x) => x.tier !== "informational").slice(0, 5)) {
      m.finalVerdict = "REGRESSION";
      m.deltaAbs = 100;
      m.deltaPct = 25;
    }
    const md = renderComment(fx);
    expect(md).toContain("and 2 more");
    assertHeadlineNumbersInTable(md, "truncated-headline");
  });

  it("appends verbatim TRAI attribution when preset source starts with TRAI", () => {
    const fx = loadFixture("unchanged.json");
    fx.environment.preset.source = "TRAI MySpeed Feb-Mar 2025";
    fx.environment.preset.verified = true;
    const md = renderComment(fx);
    expect(md).toContain(`Attribution: ${TRAI_ATTRIBUTION_TEXT}`);
    expect(md).toContain("source: TRAI MySpeed Feb-Mar 2025");
  });

  it("renders run context line with redacted query params and omits missing fields", () => {
    const fx = loadFixture("unchanged.json");
    fx.context = {
      baseUrl: "https://base.example.com/?token=SUPERSECRET&weight=heavy",
      headUrl: "https://head.example.com/?api_key=MYKEY123",
      baseRef: "aaa1111",
      headRef: "bbb2222",
      flowName: "checkout",
      runUrl: "https://github.com/org/repo/actions/runs/999?sig=SIGVAL",
    };
    const md = renderComment(fx);
    expect(md).toContain("**Run:**");
    expect(md).toContain("aaa1111");
    expect(md).toContain("bbb2222");
    expect(md).toContain("flow `checkout`");
    expect(md).toContain("token=REDACTED");
    expect(md).toContain("api_key=REDACTED");
    expect(md).toContain("sig=REDACTED");
    expect(md).not.toContain("SUPERSECRET");
    expect(md).not.toContain("MYKEY123");
    expect(md).not.toContain("SIGVAL");
  });

  it("formats Run line with linked 7-char SHAs, 'page load' for single goto, static labels, and no docker hostnames", () => {
    const fx = loadFixture("unchanged.json");
    fx.base.stepCount = 1;
    fx.head.stepCount = 1;
    fx.context = {
      baseUrl: "http://base:8080/",
      headUrl: "http://head:8080/",
      baseLabel: "static build of 1234567",
      headLabel: "static build of abcdef0",
      baseRef: "1234567890abcdef1234567890abcdef12345678",
      headRef: "abcdef0123456789abcdef0123456789abcdef01",
      flowName: "url:http://head:8080/",
      runUrl: "https://github.com/org/repo/actions/runs/555",
      repoUrl: "https://github.com/org/repo",
    };

    const shown = renderComment(fx, { showUrls: true });
    expect(shown).toContain(
      "[`1234567`](https://github.com/org/repo/commit/1234567890abcdef1234567890abcdef12345678)"
    );
    expect(shown).toContain(
      "[`abcdef0`](https://github.com/org/repo/commit/abcdef0123456789abcdef0123456789abcdef01)"
    );
    expect(shown).toContain("flow `page load`");
    expect(shown).not.toContain("http://base:8080");
    expect(shown).not.toContain("http://head:8080");

    const hidden = renderComment(fx, { showUrls: false });
    expect(hidden).toContain("static build of 1234567");
    expect(hidden).toContain("workflow run (hidden)");
    expect(hidden).not.toContain("https://github.com/org/repo");
  });

  it("opens 'What changed in requests' when bytes verdict is REGRESSION/IMPROVEMENT and collapses otherwise", () => {
    const sampleDiff = {
      keyRule: "method + origin + path (query string dropped)",
      thresholdKb: 1,
      maxRows: 10,
      baseValidPasses: 3,
      headValidPasses: 3,
      rows: [
        {
          key: "GET http://127.0.0.1:4194/assets/hero.bmp",
          method: "GET",
          url: "http://127.0.0.1:4194/assets/hero.bmp",
          resourceType: "image",
          label: "larger" as const,
          baseMedianBytes: 1_051_432,
          headMedianBytes: 1_256_632,
          deltaBytes: 205_200,
          baseMedianKb: 1026.79,
          headMedianKb: 1227.18,
          deltaKb: 200.39,
        },
      ],
    };

    const reg = loadFixture("regression-payload.json");
    reg.resourceDiff = sampleDiff;
    const regMd = renderComment(reg);
    expect(regMd).toContain("<details open>\n<summary>What changed in requests (1)</summary>");
    expect(regMd).toContain("hero.bmp");
    expect(regMd).toContain("+200.4 KB");

    const unch = loadFixture("unchanged.json");
    unch.resourceDiff = sampleDiff;
    const unchMd = renderComment(unch);
    expect(unchMd).toContain("<details>\n<summary>What changed in requests (1)</summary>");
  });

  it("flags non-netem shaping clearly", () => {
    const fx = loadFixture("unchanged.json");
    fx.environment.shapingMethod = "cdp-emulation";
    fx.environment.shapingFallbackReason = "no NET_ADMIN";
    const md = renderComment(fx);
    expect(md).toContain("not kernel netem");
    expect(md).toContain("no NET_ADMIN");
  });

  it("renders per-field provenance for v2 presets and appends verbatim TRAI attribution when any field source starts with TRAI", () => {
    const fx = loadFixture("unchanged.json");
    fx.environment.preset = {
      name: "india-4g-p20",
      schemaVersion: 2,
      sourceSchemaVersion: 2,
      verified: false,
      source: "TRAI MySpeed, Feb-Mar 2025, 8 non-metro circles x 3 operators, cleaned pooled P20, see pipelines/trai",
      origin: "builtin",
      path: null,
      network: {
        downloadKbps: 4087,
        uploadKbps: 802,
        rttMs: 150,
        jitterMs: 0,
        packetLossPct: 0,
      },
      device: {
        cpuSlowdown: 4,
        memoryMb: 2048,
        cpus: 2,
      },
      fieldProvenance: {
        network: {
          downloadKbps: {
            basis: "data",
            source: "TRAI MySpeed, Feb-Mar 2025, 8 non-metro circles x 3 operators, cleaned pooled P20, see pipelines/trai",
            notes: "P20",
          },
          uploadKbps: {
            basis: "data",
            source: "TRAI MySpeed, Feb-Mar 2025, 8 non-metro circles x 3 operators, cleaned pooled P20, see pipelines/trai",
            notes: "P20",
          },
          rttMs: { basis: "assumption", source: "", notes: "assumed" },
          jitterMs: { basis: "assumption", source: "", notes: "none" },
          packetLossPct: { basis: "assumption", source: "", notes: "none" },
        },
        device: {
          cpuSlowdown: { basis: "assumption", source: "", notes: "multiplier" },
          memoryMb: { basis: "assumption", source: "", notes: "limit" },
          cpus: { basis: "assumption", source: "", notes: "quota" },
        },
      },
    };
    const md = renderComment(fx);
    assertHonestyRules(md, "v2-per-field");
    expect(md).toContain(
      "Download 4087 kbps / upload 802 kbps: TRAI MySpeed (data). RTT 150 ms: assumption. Jitter/loss: none applied. CPU slowdown 4x: assumption."
    );
    expect(md).toContain(`Attribution: ${TRAI_ATTRIBUTION_TEXT}`);
  });

  it("renders adapted v1 presets with all fields marked as assumptions", () => {
    const fx = loadFixture("unchanged.json");
    fx.environment.preset = {
      name: "legacy-custom",
      schemaVersion: 2,
      sourceSchemaVersion: 1,
      verified: false,
      source: "",
      origin: "custom",
      path: "legacy.json",
      network: {
        downloadKbps: 2500,
        uploadKbps: 800,
        rttMs: 120,
        jitterMs: 20,
        packetLossPct: 0,
      },
      device: {
        cpuSlowdown: 4,
        memoryMb: 2048,
        cpus: 2,
      },
      fieldProvenance: {
        network: {
          downloadKbps: { basis: "assumption", source: "", notes: "v1" },
          uploadKbps: { basis: "assumption", source: "", notes: "v1" },
          rttMs: { basis: "assumption", source: "", notes: "v1" },
          jitterMs: { basis: "assumption", source: "", notes: "v1" },
          packetLossPct: { basis: "assumption", source: "", notes: "v1" },
        },
        device: {
          cpuSlowdown: { basis: "assumption", source: "", notes: "v1" },
          memoryMb: { basis: "assumption", source: "", notes: "v1" },
          cpus: { basis: "assumption", source: "", notes: "v1" },
        },
      },
    };
    const md = renderComment(fx);
    assertHonestyRules(md, "v1-adapted");
    expect(md).toContain("Download 2500 kbps / upload 800 kbps: assumption.");
    expect(md).toContain("RTT 120 ms: assumption.");
    expect(md).toContain("jitter 20 ms (assumption)");
    expect(md).toContain("CPU slowdown 4x: assumption.");
    expect(md).toContain("Legacy schemaVersion 1 preset");
    expect(md).not.toContain("(data)");
  });

  it("renders plain-word explanation when Transferred bytes goes UNVERIFIED (golden)", () => {
    const fx = loadFixture("unverified-bytes.json");
    const md = renderComment(fx);
    assertHonestyRules(md, "unverified-bytes.json");
    expect(md).toContain("Why Transferred bytes has no verdict:");
    expect(md).toContain("Transfer accounting did not match on base: 10.9 KB of traffic could not be attributed");
    expect(md).toContain("https://preview.example/widget.js");
    expect(md).toBe(loadGoldenMd("unverified-bytes.json"));

    const hidden = renderComment(fx, { showUrls: false });
    expect(hidden).not.toContain("preview.example");
    expect(hidden).toContain("/widget.js");
  });

  it("renders blocked requests note when requests were blocked on both sides", () => {
    const fx = loadFixture("unchanged.json");
    fx.blockedRequests = {
      patterns: ["**/.netlify/scripts/hud*", "https://vercel.live/_next-live/feedback/*"],
      defaultsEnabled: true,
      baseCount: 6,
      headCount: 6,
      totalCount: 12,
      matchedPatterns: ["**/.netlify/scripts/hud*"],
    };
    const md = renderComment(fx);
    assertHonestyRules(md, "blocked-requests");
    expect(md).toContain(
      "Blocked 12 request(s) on both sides: `**/.netlify/scripts/hud*`."
    );
  });

  it("renders UNMEASURABLE headline, no verdicts, and open Target health table", () => {
    const fx = loadFixture("unchanged.json");
    fx.overallVerdict = "UNMEASURABLE";
    fx.targetHealth = {
      unmeasurable: true,
      reasons: [
        "head redirected from https://preview.vercel.app to a different site (https://vercel.com).",
      ],
      warnings: [
        'head page title looks like an auth/access wall: "Login – Vercel" (HTTP 200, final URL: https://vercel.com/login).',
      ],
      base: {
        requestedUrl: "https://prod.example.com/",
        requestedOrigin: "https://prod.example.com",
        finalUrl: "https://prod.example.com/",
        finalOrigin: "https://prod.example.com",
        status: 200,
        title: "Demo Store",
        documentBytes: 1500,
      },
      head: {
        requestedUrl: "https://preview.vercel.app/",
        requestedOrigin: "https://preview.vercel.app",
        finalUrl: "https://vercel.com/login",
        finalOrigin: "https://vercel.com",
        status: 200,
        title: "Login – Vercel",
        documentBytes: 4200,
      },
    };
    fx.metrics = fx.metrics.map((m) =>
      m.tier === "informational" ? m : { ...m, finalVerdict: "NO_VERDICT" }
    );
    const md = renderComment(fx);
    assertHonestyRules(md, "unmeasurable");
    expect(md).toContain("## VitalTest: Target could not be measured (no verdicts)");
    expect(md).toContain("No verdict (unmeasurable)");
    expect(md).not.toContain("No significant change");
    expect(md).toContain("<details open>\n<summary>Target health</summary>");
    // SEC-02: document titles are omitted from PR comments (summary only when show-titles=true).
    expect(md).not.toContain("Login – Vercel");
    expect(md).not.toContain("| Document size | Title |");
  });

  it("renders non-blocking warning for auth wall served with HTTP 200", () => {
    const fx = loadFixture("unchanged.json");
    fx.targetHealth = {
      unmeasurable: false,
      reasons: [],
      warnings: [
        "head page title looks like an auth/access wall (HTTP 200, final URL: https://preview.example/).",
        "Document titles differ between base and head.",
      ],
      base: {
        requestedUrl: "https://prod.example/",
        requestedOrigin: "https://prod.example",
        finalUrl: "https://prod.example/",
        finalOrigin: "https://prod.example",
        status: 200,
        title: "Demo Store",
        documentBytes: 1500,
      },
      head: {
        requestedUrl: "https://preview.example/",
        requestedOrigin: "https://preview.example",
        finalUrl: "https://preview.example/",
        finalOrigin: "https://preview.example",
        status: 200,
        title: "Sign in",
        documentBytes: 1800,
      },
    };
    const md = renderComment(fx);
    assertHonestyRules(md, "auth-wall-200");
    expect(md).toContain("## VitalTest: No significant change detected");
    expect(md).toContain("> **Target warning:**");
    expect(md).toContain("auth/access wall");
    expect(md).toContain("<details open>\n<summary>Target health</summary>");
    // Document titles must NOT appear as a column or value in PR comments (SEC-02).
    expect(md).not.toContain("| Document size | Title |");
    expect(md).not.toContain("Demo Store");
    expect(md).not.toContain("Sign in");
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
        identities: Array.from(
          { length: 1000 },
          (_, i) => `IMG#item-${i}-${"x".repeat(80)}`
        ),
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
    expect(md).toContain(
      "truncated to keep this comment under GitHub's 65,536-character limit"
    );
  });
});

function createMockOctokit(
  initialPages: IssueCommentSummary[][],
  options?: {
    viewerLogin?: string;
    getAuthStatus?: number;
    writeErrorStatus?: number;
    writeErrorMessage?: string;
  }
) {
  const store: IssueCommentSummary[] = initialPages.flat().map((c) => ({ ...c }));
  let nextId = Math.max(100, ...store.map((c) => c.id)) + 1;
  const calls: string[] = [];

  const octokit: OctokitLike = {
    rest: {
      users: {
        getAuthenticated: async () => {
          calls.push("users.getAuthenticated");
          if (options?.getAuthStatus) {
            throw Object.assign(new Error("auth forbidden"), {
              status: options.getAuthStatus,
            });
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
          const created = {
            id: nextId++,
            body,
            user: { login: options?.viewerLogin ?? "vitaltest-bot" },
          };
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

  it("FM-01: falls back cleanly on 404 and 422 without throwing", async () => {
    for (const status of [404, 422] as const) {
      const mock = createMockOctokit([[]], {
        viewerLogin: "vitaltest-bot",
        writeErrorStatus: status,
        writeErrorMessage: `HTTP ${status} error`,
      });
      const res = await upsertComment({
        octokit: mock.octokit,
        owner: "org",
        repo: "app",
        issueNumber: 1,
        body: `${REPORT_MARKER}\nreport`,
        logger: () => {},
      });
      expect(res.action).toBe("fallback-summary");
      expect(res.reason).toContain(String(status));
    }
  });

  it("FM-01: retries ONCE on 429 honoring Retry-After (capped at 60s), then falls back", async () => {
    const sleptMs: number[] = [];
    let createCalls = 0;
    const octokit: OctokitLike = {
      rest: {
        users: { getAuthenticated: async () => ({ data: { login: "vitaltest-bot" } }) },
        issues: {
          listComments: async () => ({ data: [] }),
          createComment: async () => {
            createCalls += 1;
            throw Object.assign(new Error("secondary rate limit"), {
              status: 429,
              response: { headers: { "retry-after": "120" } },
            });
          },
          updateComment: async () => ({ data: { id: 1 } }),
        },
      },
    };
    const res = await upsertComment({
      octokit,
      owner: "org",
      repo: "app",
      issueNumber: 1,
      body: `${REPORT_MARKER}\nreport`,
      logger: () => {},
      sleepFn: async (ms) => {
        sleptMs.push(ms);
      },
    });
    expect(createCalls).toBe(2);
    expect(sleptMs).toEqual([60_000]);
    expect(res.action).toBe("fallback-summary");
    expect(res.reason).toContain("429");
  });

  it("SEC-02 & output injection: omits document titles from PR comment and escapes hostile page strings", () => {
    const fx = loadFixture("unchanged.json");
    fx.targetHealth = {
      unmeasurable: false,
      reasons: [],
      warnings: [
        `Hostile @everyone ![pwn](https://evil.test/x) <script>alert(1)</script> ${REPORT_MARKER}`,
      ],
      base: {
        requestedUrl: "https://base.example/",
        requestedOrigin: "https://base.example",
        finalUrl: "https://base.example/",
        finalOrigin: "https://base.example",
        status: 200,
        title: "SECRET_TITLE_CANARY_8899",
        documentBytes: 1234,
      },
      head: {
        requestedUrl: "https://head.example/",
        requestedOrigin: "https://head.example",
        finalUrl: "https://head.example/",
        finalOrigin: "https://head.example",
        status: 200,
        title: "HEAD_TITLE_CANARY_9911",
        documentBytes: 1234,
      },
    };
    fx.lcpDiagnostics = {
      base: {
        ttfbMs: 100,
        resourceLoadDelayMs: 10,
        requestQueueMs: 0,
        resourceLoadDurationMs: 20,
        elementRenderDelayMs: 5,
        distinctElements: 1,
        changedPasses: 0,
        identities: ["IMG#evil`pipe|@bob (https://base.example/a.png)"],
      },
      head: {
        ttfbMs: 100,
        resourceLoadDelayMs: 10,
        requestQueueMs: 0,
        resourceLoadDurationMs: 20,
        elementRenderDelayMs: 5,
        distinctElements: 1,
        changedPasses: 0,
        identities: ["IMG#ok (https://head.example/a.png)"],
      },
    };
    fx.warnings = [
      `Bad warning <img src=x onerror=alert(1)> @team ${REPORT_MARKER} | pipe \`bt\``,
    ];

    const md = renderComment(fx);
    expect(md).not.toContain("SECRET_TITLE_CANARY_8899");
    expect(md).not.toContain("HEAD_TITLE_CANARY_9911");
    expect(md).not.toContain("<script>");
    expect(md).not.toContain("<img src=x");
    expect(md).not.toContain("![pwn](");
    expect(md.split(REPORT_MARKER).length - 1).toBe(1);
    expect(md).not.toMatch(/(?:^|\s)@everyone\b/);
    expect(md).not.toMatch(/(?:^|\s)@team\b/);
  });
});
