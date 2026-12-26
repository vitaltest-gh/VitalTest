# CONTEXT.md — VitalTest (read fully before every task)

This file is the source of truth for scope, stack, and rules. If a request conflicts with this file, STOP and ask. Do not silently expand scope.

---

## 1. What VitalTest is

A pre-merge web performance and mobile-resilience testing tool for **real Indian networks and budget Android devices**.

- **Problem:** Web apps are built and tested on fast laptops and fiber, but many Indian users (Tier-2/3/4) are on low-end Android phones over congested, high-latency, lossy 4G. Regressions ship because nobody tests that way.
- **Solution:** A GitHub Action plus a Dockerized Playwright runner that executes multi-step user flows under kernel-level network shaping (`tc netem`) and CPU/RAM caps, compares results with the `main` baseline, and posts a regression report as a **single, updating GitHub PR comment**.
- **Customer (ICP):** Seed to Series C Indian B2C/B2B startups with mobile-heavy funnels (fintech, D2C, edtech, agritech, healthcare, logistics).
- **Out of scope markets for v1:** freelancers, Indian government portals.
- **Business model (hypothesis, NOT validated):** open-source runner; paid hosted baselines/history, API keys, later an India-region self-hosted runner.

---

## 2. Non-negotiable product rules

1. **Ground truth only.** All metrics come from real headless Chromium runs via Playwright with real shaping and CPU throttling. NEVER predict or estimate load times with models or heuristics.
2. **The PR comment is the product.** Clarity, accuracy, and speed of the report matter more than any dashboard.
3. **Advisory by default.** Never hard-block merges in v1. Always run **3 passes and report the median**, and also report the spread.
4. **No 0–100 scores.** Output raw metrics: **LCP, TBT, scripted click-to-paint latency, JS heap peak (MB), total transferred (KB)**, plus a **5-frame filmstrip** (1s, 3s, 5s, 7s, 9s).
5. **Security first.** Private source code is never uploaded to our servers. The Action runs in the customer's CI and reads only the PR's `git diff` locally. Support BYOK and a strict `--no-ai` mode.
6. **Data licensing.** Use ONLY commercially permissible data: TRAI MySpeed (GODL) and Google CrUX. NEVER use or reference Ookla Open Data (CC BY-NC-SA, non-commercial).
7. **Honest claims.** Never claim Linux container throttling replicates Android OEM thermal throttling or real Android OOM tab kills. TBT and scripted click-to-paint are lab proxies for INP, not INP itself. `cpuSlowdown` is a multiplier on the host CPU, so results vary by runner speed; every report must record the environment and a CPU benchmark so this is visible.
8. **No fabricated data.** Preset numbers are placeholders until `provenance.verified === true`. Never invent TRAI/CrUX figures or cite sources you have not been given.
9. **Always label how shaping was done.** Every result records `shapingMethod`: `netem` | `toxiproxy` | `cdp-emulation` | `none`. CDP emulation cannot do jitter or packet loss; results using it must say so.

---

## 3. Roadmap

| Phase | Deliverable | Status |
|---|---|---|
| **1** | Standalone runner CLI (see section 8). No GitHub, no database. | **done** |
| **2** | `apps/action`: GitHub Action + idempotent PR comment (paired design needs no stored baselines) | **CURRENT** |
| 3 | `apps/api`: optional thin Fastify + Drizzle + Supabase (history, API keys, billing) | optional / later |
| 4 | `packages/analyzer`: git diff parser + Vercel AI SDK + Zod validation | later |
| 5 | Razorpay billing + landing page, then trend dashboard | later |

**Only work on the CURRENT step of the CURRENT phase unless told otherwise.**

### Deliberately cut or deferred (do NOT build or install)
- Turborepo (plain pnpm workspaces)
- BullMQ / Valkey / any job queue (audits run in customer CI)
- Kubernetes, Kafka, microservices
- Python + DuckDB data pipeline (presets are hand-authored for now)
- Web dashboard until Phase 5
- IDE extensions, district-level network selectors, physical device farms, multi-tenant admin UI, GitHub App (use API key later)

These may be added later when a real need appears. Do not pre-build them.

---

## 4. Tech stack

TypeScript-first, Node LTS (24), pnpm workspaces. Python is not used in v1.

| Layer | Technology |
|---|---|
| Monorepo | pnpm workspaces (no Turborepo) |
| Browser | Playwright (Chromium), exact pinned version + matching `mcr.microsoft.com/playwright` image tag |
| Network shaping | `@sitespeed.io/throttle` (`tc netem`). Verify in the installed version's docs which of latency, jitter, and packet loss it supports; if jitter/loss are not supported, call `tc netem` directly. Fallbacks: Toxiproxy, then CDP `Network.emulateNetworkConditions` (labelled) |
| CPU throttling | CDP `Emulation.setCPUThrottlingRate` |
| Memory/CPU caps | Docker `--memory`, `--cpus` |
| Metrics | `PerformanceObserver` (LCP, longtask), `web-vitals`, CDP `Performance.getMetrics`, CDP Network / HAR |
| Media | CDP `Page.startScreencast` + `ffmpeg` |
| CLI | `commander` or `citty` (pick one, ask first), Zod for validation |
| Tests | Vitest |

Later phases (not now): `@actions/core`, `@octokit/rest`, Fastify, Drizzle, Supabase, Vercel AI SDK.

---

## 5. Repository structure (Phase 1)

```text
vitaltest/
├── CONTEXT.md
├── README.md
├── packages/
│   ├── presets/       # Step 1.1: Zod-validated preset JSON
│   └── runner/        # Steps 1.2-1.5: Playwright harness + CLI
├── fixtures/
│   └── site/          # tiny deterministic test site (static server)
├── docker/
│   └── runner.Dockerfile
├── pnpm-workspace.yaml
└── tsconfig.base.json
```

Create only what the current step needs. `apps/` appears in Phase 2+.

---

## 6. Engineering conventions

- `strict: true`, `noUncheckedIndexedAccess: true`, ESM.
- **Pin exact dependency versions** (no `^` or `~`). Pin Playwright and its Docker base image together.
- Validate ALL external input with Zod: CLI flags, preset JSON, flow files, and (later) API payloads and LLM output.
- `packages/runner` must stay decoupled from GitHub and any database. It reads presets ONLY via `loadPreset()` from `@vitaltest/presets`.
- Pure functions for aggregation (median, spread, frame selection) with unit tests. Browser-dependent code is thin and isolated.
- `tc netem` needs `--cap-add=NET_ADMIN`, `iproute2` in the image, and the `ifb` kernel module on the host. It is NOT reliably available on Windows/WSL2, macOS Docker, or sandboxed IDE terminals. **Never claim netem works without having run it on real Linux.** Steps that need Linux say so, and the human verifies them.
- Never hardcode or log secrets. Environment variables only; `.env.example` with placeholders.
- (Later) PR comments are idempotent via hidden marker `<!-- vitaltest-pr-report -->`; AI hints referencing a file not in the PR's `git diff` are programmatically rejected; hosted URL endpoints need an SSRF guard (block private/loopback/link-local ranges after DNS resolution).

---

## 7. Rules for the coding agent

1. **Plan first.** Show a short plan (files to create or change) before writing code.
2. **Stay in scope.** Do exactly what the prompt asks, in the current step. No bonus features, no extra packages, no refactors of unrelated files.
3. **Ask before adding dependencies** not listed here, and say why.
4. **Every task ends with acceptance checks** the human can run. Run them yourself and report the REAL output. Never say "done" without running them.
5. **Do not fabricate.** If you cannot verify something (a metric, a library API, whether netem works, a data source), say so plainly.
6. **Report honestly.** If a test fails, a step was skipped, or something was mocked, say it explicitly.
7. **Small commits.** One logical change at a time.
8. **Boring, readable code.** No clever abstractions the project does not need yet.
9. If a requirement here seems wrong or risky, flag it and propose an alternative instead of silently deviating.

---

## 8. Phase 1 — Standalone runner CLI

### Goal
```
vitaltest run --flow <file.json> | --url <url>  --preset <name>  [--passes 3] [--out ./out] [--shaping auto|netem|cdp|none]
```
Runs a page or a multi-step flow under a preset's network/CPU limits, does N passes (default 3), and writes median metrics, spread, raw per-pass data, HAR, and a 5-frame filmstrip. No GitHub, no database.

### Flow file format (Zod-validated JSON)
```json
{
  "name": "search-and-add-to-cart",
  "steps": [
    { "type": "goto", "url": "http://localhost:4173/" },
    { "type": "fill", "selector": "#search", "value": "shoes" },
    { "type": "click", "selector": "#search-btn", "measure": "search" },
    { "type": "click", "selector": ".add-to-cart", "measure": "add-to-cart" }
  ]
}
```
Step types for v1: `goto`, `click`, `fill`, `waitForSelector`. `measure` on a click records click-to-paint for that step. `--url` is shorthand for a one-step `goto` flow.

### Metric definitions (document these in code comments and in the output)
- **LCP:** via `PerformanceObserver` (`largest-contentful-paint`), last entry before the page settles.
- **TBT:** sum of `(duration − 50ms)` over `longtask` entries after FCP. Lab approximation; differs slightly from Lighthouse's FCP-to-TTI window. Say so.
- **Click-to-paint (scripted):** time from click dispatch to the first double-`requestAnimationFrame` after the first DOM mutation that follows the click (the first visual response). If no mutation occurs within 5s, record `null` and a warning. A lab proxy for INP, not INP.
- **JS heap peak (MB):** max `JSHeapUsedSize` from periodic CDP `Performance.getMetrics` sampling. Note the sampling interval; a peak between samples can be missed.
- **Total transferred (KB):** encoded bytes from CDP network events / HAR.

### Output (`--out` directory)
- `results.json` (Zod-schema'd): per-metric `median`, `min`, `max`, `values[]` (one per pass), `cv` (stdev/mean); a per-pass `unstable` flag when spread is high.
- `pass-1.har`, `pass-2.har`, `pass-3.har`
- `filmstrip.webp` (or `.jpg`): 5 frames at 1s, 3s, 5s, 7s, 9s
- `environment` block inside `results.json`: preset name + version, `shapingMethod`, Chromium/Playwright/Node versions, host CPU model and core count, and a fixed-workload **CPU benchmark time (ms)** measured on the same machine in the same run.

### Steps (do ONE at a time; only the CURRENT one)

**1.1 — done: scaffold + `packages/presets`**
Zod `PresetSchema` (schemaVersion 1; `network{downloadKbps, uploadKbps, rttMs, jitterMs, packetLossPct}`, `device{cpuSlowdown, memoryMb, cpus}`, `provenance{source, notes, verified}`), three placeholder presets (`tier2-jio-peak`, `tier3-patchy-4g`, `budget-android-floor`), `listPresets()`, `loadPreset()`, Vitest tests, `run show-preset <name>` CLI.
Done: `pnpm install && pnpm typecheck && pnpm test` pass; `run show-preset tier3-patchy-4g` prints valid JSON; `run show-preset nonexistent` exits non-zero listing valid names.

**1.2 — done: runner core (works on ANY OS, CDP emulation only)**
`packages/runner`: Playwright harness, flow loader, metric collection, N-pass aggregation (median/min/max/cv), HAR, environment block, CPU benchmark, `fixtures/site` test site (static server with one heavy asset, a search box, and buttons). Shaping via CDP emulation, labelled `cdp-emulation`.
Done: `vitaltest run --flow fixtures/flows/basic.json --preset tier3-patchy-4g` produces `results.json` that passes its own Zod schema; aggregation unit tests pass; heavier fixture variants show measurably worse LCP than the light one.

**1.3 — DONE (network shaping only): Docker + kernel shaping**
`docker/runner.Dockerfile` (pinned Playwright image + pinned Node `24.23.0` + `iproute2` + ffmpeg), netem shaping wrapper, graceful fallback to CDP with a labelled `shapingMethod`, `--preset-file` support, and calibration presets. Verified on Linux (`calibration-rate-only`: `2369.5` kbps vs `2500`, RTT `26.58` ms; `calibration-latency-only`: RTT `253.5` ms vs `250`; cleanup leaves `noqueue` only and no `ifb0`).

Known verified limitations (Step 1.3):
- Under 3% packet loss (`tier3-patchy-4g`) with `netem`, LCP varied `6.48 s – 18.60 s` across 3 passes (`cv = 0.450`) on a deterministic fixture. Lossy presets are not suitable for median diffing. Current loss values are unverified placeholder assumptions (the updated TRAI MySpeed app states it measures latency, jitter, and packet loss, while legacy `data.gov.in` CSV exports only document throughput and signal strength; actual published export schemas have not yet been verified).
- **Until Step 1.3b is resolved, CPU slowdown must NOT be presented as a verified feature.** Claim wording for CPU: *"CPU throttling is verified per pass and effective slowdown is reported"* — never "emulates a specific phone".
- Step 1.3b findings:
  - VM (VirtualBox): CPU throttle in band in `10–16` of `20` trials (conditions `c1`–`c5`; `c4*` post+500ms was `10/20`, `c1` `13/20`, `c3` `16/20` host and `12/20` Docker `--cpus=2`).
  - GitHub `ubuntu-latest`, two runs on different CPU models (`AMD EPYC 7763` and `9V45`): `20/20` in band for `c1` and `c3` in both runs, effective slowdown `3.93x–4.44x` for requested `4x`.
  - Conclusion: the instability is VM-specific as far as tested; the reference environment is a GitHub-hosted runner; per-pass verification stays as a safeguard.
  - **Not yet tested on the GitHub-hosted runner:** Docker `--cpus` limits, `tc netem`, and concurrent-load conditions (tracked in Step `1.3c`).
- The shaping probe's `achievedDownloadKbps` reads low on short transfers at high RTT (TCP slow start).

**1.3b — DONE (experiment + per-pass verification safeguard): CPU throttle reliability**
Controlled experiment ([`scripts/cpu-throttle-experiment.ts`](./scripts/cpu-throttle-experiment.ts)) established the instability is VM-specific as far as tested (see GitHub `ubuntu-latest` results above). Per-pass verification stays active as a safeguard: interleaved same-origin unthrottled baseline, pre- and post-flow probes, `cpuThrottleVerified`, `<out>/invalid/` HAR retention, and capped retries (`MAX_CPU_THROTTLE_RETRIES = 5`).
- Known failing test on VirtualBox VM (kept strict behind `RUN_CPU_THROTTLE_TESTS=1` so `RUN_BROWSER_TESTS=1` stays green without weakening any assertion): `scales fixed-work ?cpu=work wall-clock duration by at least 2.5x under 4x CPU throttling` in `packages/runner/src/smoke.browser.test.ts`. See [`scripts/cpu-throttle-experiment.ts`](./scripts/cpu-throttle-experiment.ts).

**1.3c — DONE: Verify real pipeline on GitHub-hosted runner**
Two clean GitHub-hosted runner runs verified `sch_netem` + `ifb`, Docker + `tc netem`, teardown (`tc qdisc show`), and per-pass CPU verification via [`.github/workflows/runner-verification.yml`](./.github/workflows/runner-verification.yml) and [`scripts/summarize-results.ts`](./scripts/summarize-results.ts).

**1.4 — DONE (study complete; findings recorded below): flakiness harness + sensitivity study (`1.4b`)**
`scripts/flake-run.sh`, `scripts/flake-analyze.ts`, `scripts/flake-compare.ts`, `scripts/sensitivity-run.sh`, and `scripts/sensitivity-analyze.ts` with GitHub Actions workflows. Decisions and evidence recorded from the studies:
- **Stored baselines from another job cannot give verdicts for CPU-bound metrics:** TBT median differs across three hosts (`805 ms` on `Xeon 6973P-C`, `1208 ms` on `EPYC 9V74`, and `1518 ms` on a third runner host) for the same code (probe baselines `62.75 ms` vs `85.8 ms` on the first two).
- **Same-job paired measurement:** Therefore `BASE` and `HEAD` are measured in the **same job**, alternating in ABBA order.
- **Sensitivity study evidence (`AMD EPYC 7763`, `10` base vs `10` variant runs):**
  - `+200 KB` payload moved LCP `+14.4%` and transferred KB `+19.4%`, detected `100%` at a `10%` threshold and `0%` at `20%`, with `0%` base false alarms.
  - `+1` fixed-work task moved TBT `+18.5%`, detected `100%` at `10%` and `25%` at `20%`.
  - At `1%` packet loss, the same LCP base-vs-base false-alarm rate was `18.9%` at `10%` and `8.9%` at `50%`, while bytes, TBT, and click base false alarms were `0%`.
- **Preset verdict tiers:** Loss-free presets (rate+latency, optional jitter) are verdict-capable; `0.5–1%` loss presets keep LCP/FCP verdict-capable ONLY via **confirm-on-flag**; `3%` loss presets are **resilience-only** (range shown, no verdict).
- **Validation status:** Per-metric thresholds in `compareConfig.ts` were chosen from this sensitivity data, so they are **NOT yet validated** (pending `aa-test.yml` and `ab-test.yml`).
- **Study limits:** Local deterministic fixture (best case); cross-job evidence is from `3` hardware samples.

**1.5 — DONE (engine built; thresholds unvalidated): paired comparison engine (`vitaltest compare`)**
CLI `vitaltest compare --base <url|flow> --head <url|flow> --preset|--preset-file <p> [--pairs 3] [--out dir] [--shaping auto|netem|cdp|none]` with ABBA scheduling, per-side warmup and CPU-throttle retry, confirm-on-flag (`+3` extra pairs), loss-regime gating (`loss-free` / `low` / `resilience`), `compare.json` + `compare.md`, and manual `aa-test.yml` / `ab-test.yml` validation workflows.

**1.5b — DONE (validation runs complete; evidence recorded below): per-metric thresholds and graded regressions**
Replaces the single `20%` relative threshold with a per-metric `{ relThreshold, absFloor, regimes }` rule table (`totalTransferredKb` `5% / 5 KB`; `lcpMs`/`fcpMs` `10% / 50 ms`, `confirmRequired` under low loss; `tbtMs` `10% / 50 ms`, throttle-verified passes only; `clickToPaintMs.*` `20% / 10 ms`; `jsHeapPeakMb` informational), adds graded fixture variants (`payload-100k`, `payload-50k`, `task-half`, `click-5`, `click-10`), updates `aa-test.yml` and `ab-test.yml` summaries. Validation evidence:
- **A/A on `Xeon 8573C` (`20` comparisons per condition):** `c1` `0/20` flagged; `c4` `4/20` flagged in round 1 and `1/20` after confirm-on-flag.
- **A/B on `Xeon 6973P-C` (`10` comparisons per cell):** detected `click` `+79.5 ms` and `+20.4 ms` `10/10` but `+1.6 ms` `0/10`; `payload` `+422 ms` LCP `10/10`, `+208 ms` and `+108 ms` LCP `0/10` (bytes caught the `+100 KB` payload `10/10` and missed `+51 KB` at `4.9%` vs a `5%` threshold); `+1` task TBT `9/10`, `half-task` `0/10`.
- **Thresholds were NOT retuned on this data.**

**1.5c — DONE (code built; first real-page A/A exposed HAR bug below): trust fix, long-task informational metrics, and real-page A/A workflow**
Fixes `compare` so any insufficient valid passes (round 1 or confirm round) forces EVERY verdict metric to `INCONCLUSIVE` (never `UNCHANGED`), records informational `longTaskCount` and `longTaskTotalMs` (excluding probe windows) next to `tbtMs` in `compare.md`, adds `--max-parallel 1` politeness guard + `documentStatus` / `requestCount` capture, and adds manual `.github/workflows/realpage-aa.yml` (authorized sites only).
- **Real-page A/A finding (`https://www.demoblaze.com/`, `EPYC 9V45`):** failed `10/10` on the first pass because HAR reconciliation threw on one entry, `blob:https://www.demoblaze.com/<id>` (`resourceType` `script`, `status` `-1`, `_transferSize` `-1`, `headersSize` `-1`, `bodySize` `-1`), which has no sizes; the other `29` entries sum to `2214.19 KB`, matching CDP's `2214.19 KB` exactly. `24%` of that page's bytes are one HLS media segment (`status` `206`).

**1.5d — DONE (live Option A verified; real-page A/A evidence below): real-page robustness**
Scheme-aware non-throwing HAR reconciliation (`OK` / `OK_WITH_UNMEASURED` / `MISMATCH`, skipping `blob:`/`data:`/`about:`/`file:`/`chrome-extension:`, counting unmeasured network entries, suppressing only `totalTransferredKb` to `NO_VERDICT` on `MISMATCH`), `compare-error.json` / `run-error.json` evidence preservation, workflow abort after 2 consecutive identical failures, `settleReason` / `settleMs` / `ignoredInFlight` / in-flight request logging, and Option A settle logic (`waitForNetworkQuiet`).
- **Settle-cap evidence (`https://www.demoblaze.com/`, `--shaping none`, 4 runs × 3 passes):** `12/12` passes hit the `30 s` `networkidle` cap; the **only** in-flight request each time was `blob:https://www.demoblaze.com/<uuid>`; no HTTP request was pending; the sample HAR reconciled `OK` (`2214.19 KB` vs `2214.19 KB`, `1` skipped `blob`).
- **Decision (Option A):** Replace Playwright's `waitForLoadState("networkidle")` with our own `waitForNetworkQuiet` helper installed before the first navigation, counting only `http:`/`https:` requests and ignoring `NON_NETWORK_SCHEMES` (shared with HAR reconciliation) plus `websocket` and `eventsource` resource types. `media` and everything else stay counted.
- **Real-page A/A evidence (`https://www.demoblaze.com/`, `EPYC 7763`, preset `c1-rate-latency`, `10` comparisons, `24` min):** `10/10` valid; first-round flags `5/10`, final verdicts `3/10` (`2` `REGRESSION`, `1` `IMPROVEMENT`, `2` `UNCONFIRMED`), all on `lcpMs`; LCP head-minus-base deltas ranged `-300..+486 ms` (`-17.7%..+33.0%`, median `-64 ms`); `fcpMs`, `tbtMs`, and `totalTransferredKb` produced no flags (bytes within `±0.57%`). A fixed threshold cannot fix this (would need `>35%`); the rule lacks a noise estimate.

**1.5e — DONE (in-sample replay recorded; live `lcpDiagnostics` verified `diff = 0.00 ms`): noise-aware verdicts, LCP diagnostics, and offline replay**
Adds exact two-sided Mann-Whitney U test on midranks (`separation.ts`), gates final verdicts after confirm-on-flag on practical rule AND `p < COMPARE_SEPARATION_ALPHA` (`0.05`, kept; else `"UNCONFIRMED (within noise)"`), records informational LCP element + web.dev sub-parts diagnostics (verified live on local fixture and `demoblaze.com`, `diff = 0.00 ms` on `6/6` passes), and replays stored `data/samples/{realpage,aa,ab}` comparisons offline via `scripts/replay-verdicts.ts`.
- **In-sample replay results (`160/160` exact OLD-rule match, `0` mismatches):** real-page A/A (`demoblaze`, `EPYC 7763`) any-verdict `30% → 0/10` at `α = 0.05`; A/A `1%` loss `1/20 → 0/20`; A/B `c1` detection unchanged; `1%` loss payload-LCP `9/10 → 7/10`; real-page detection power **NOT measured**; `ALPHA = 0.05` kept. Existing thresholds and floors are unchanged.

**2.1 — DONE: PR comment renderer (`apps/action`)**
Pure `renderComment(compare, { showUrls })` (`<!-- vitaltest-pr-report -->` marker, human metric names, plain-word verdicts, `n/a` deltas for `INCONCLUSIVE`/`NO_VERDICT`, requested + effective CPU slowdown, `unlimited` limits label, `Flags at` column, run context with query redaction, `"What changed in requests"` HAR diff table, 5-part LCP breakdown docs incl. `requestQueueMs`, plain-language provenance + verbatim TRAI attribution, 60,000-char size guard), idempotent `upsertComment()` with pagination, foreign-comment protection, 403 fork fallback, and secret redaction, plus 6 golden `.md` files.

**2.2a — DONE (dogfood PRs verified on GitHub; 4 defects tracked in 2.2b): Composite Action, static-dir mode, header security, and dogfood workflow**
Decisions recorded for Phase 2.2a:
- **Advisory only:** never hard-blocks merges; errors post a neutral `"VitalTest could not run: <redacted reason>"` comment and exit `0`.
- **No shell interpolation of inputs:** composite `apps/action/action.yml` passes every input via `env:` only (no `${{ }}` for inputs inside any `run:` block), and `run-action.ts` invokes processes with argument arrays only (never a shell string).
- **Never `--network host`:** always creates an isolated per-run Docker bridge network (cleaned up in `finally` and on `SIGINT`/`SIGTERM`).
- **Header security:** headers are injected via Playwright only for origins listed in `header-origins` (default: base & head origins), passed into Docker via a `0600` temp env-file (never CLI args, never echoed), masked with `::add-mask::`, and redacted across HARs (immediately after `context.close()`, before `invalid/` move or upload), `compare-error.json`, logs, and comments.
- **No GHCR publishing, no API/DB in Step 2.2a.**
- **Dogfood PR results on GitHub (`demo-pr.yml`):** Both dogfood PRs ran cleanly on `ubuntu-latest` with `netem`, effective CPU `4.2–4.3x`, `0` invalid passes. PR with `+300 KB` image flagged bytes and LCP and named `extra-banner.bmp` in the request table; text-only PR reported no significant change.
- **Four defects observed on dogfood PRs (tracked in Step 2.2b):**
  1. `resourceDiff` keyed on raw origin, so static mode `http://base:8080` vs `http://head:8080` reported replaced/changed assets as `removed` + `new` instead of matching the page's own origin across both sides.
  2. No summary block explaining which LCP sub-parts drove a flagged LCP change (`"Where the LCP change comes from"`).
  3. Run line leaked internal container hostnames (`http://base:8080/`, `http://head:8080/`), long SHAs, and raw `url:...` flow names.
  4. Shaping probe ran against the tiny target site (`~1 KB` HTML) instead of an independent `3 MB` sidecar probe container; orchestrator lacked collapsed per-phase timings and a `max-minutes` wall-clock cap.

**2.2b — DONE (dogfood PRs re-ran cleanly on GitHub; ~2 min 42 s each): Comment correctness and clarity**
Fixes the four dogfood defects above (document-origin-normalized `resourceDiff`, `"Where the LCP change comes from"` LCP attribution block, clean Run line with linked short SHAs & static labels, independent `3 MB` shaping probe sidecar, collapsed per-phase timings, and `max-minutes` timeout cap). No GHCR image publishing yet.
- **Dogfood re-run results on GitHub:** Both dogfood PRs re-ran with the 2.2b fixes, each taking about `2 min 42 s` total. A run without a confirm round took as long as one with it, suggesting fixed setup dominates runtime.

**2.2c — CURRENT: Release engineering for a public Apache-2.0 repository**
Decisions recorded:
- Make the repository public under **Apache-2.0**.
- Strategy notes (business model, ICP, pricing, speculative roadmap) should move out of the public repo (left intact in `CONTEXT.md` for owner review before deletion).
- Produce workflows/docs only; no publishing to GHCR or tagging by the agent.

**1.6 — filmstrip**
Screencast frames via CDP, select the frame at or before each of 1/3/5/7/9s (screencast only emits on visual change), stitch with ffmpeg into one compressed image.
Done: `filmstrip.webp` exists, has 5 frames, is small (target under ~300 KB), and frame selection is unit-tested.

### Phase 1 exit criteria
A developer can point the CLI at a real multi-step flow, get trustworthy median metrics with visible spread, a filmstrip, and an honest environment record. If variance is too high to trust, Phase 2 does not start until that is addressed.

---

## 9. Current focus

**Phase 1 DONE (1.1–1.5e verified; Step 1.6 filmstrip deferred). Current: Phase 2, Step 2.2c (release engineering for public Apache-2.0 repo: legal/community docs, esbuild Action bundle, GHCR release workflow, image digest pinning, container hardening, `RELEASING.md`).** Because the paired design needs no stored baselines, Phase 3 (API/DB) is optional (history, API keys, billing). Claim wording for CPU: "CPU throttling is verified per pass and effective slowdown is reported" — never "emulates a specific phone".
