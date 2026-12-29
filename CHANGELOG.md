# Changelog

All notable changes to VitalTest are documented in this file.

## 0.2.3 (unreleased — image rebuild required)

> **Image rebuild required:** `packages/runner/` and `docker/runner.Dockerfile` changed in `0.2.3` (base image `@sha256:` digest pins, HAR minimization, `COR-01`..`COR-05`, and post-redirect `serverAddr()` checks). Re-run **Release Runner Image** and update `apps/action/image-digest.json` before tagging `v0.2.3`.

### Security

- **`SEC-01` SSRF protection:** orchestrator resolves all `A`/`AAAA` DNS records for `base-url`, `head-url`, and flow `goto` URLs before launching containers, blocking loopback, private, link-local, CGNAT, unspecified, IPv4-mapped IPv6, decimal/octal/hex IPv4 forms, trailing dots, and cloud metadata hostnames. Added opt-in `allow-private-targets` input (default `false`). Runner re-checks final document origin IPs and `response.serverAddr()` after redirects and emits warnings for blocked ranges.
- **`SEC-02` HAR minimization & title privacy:** `minimizeHarObject()` strips all request/response headers, cookies, `postData`, response body text, `queryString` arrays, and `redirectURL` query strings immediately after `context.close()` (in both `run.ts` and `compare.ts`) before reconciliation, `invalid/` copy, or upload. Existing redaction remains as a second layer. Document titles are omitted from PR comments and `compare.json` by default; new `show-titles` input (default `false`) prints escaped, 80-char-truncated titles only in `$GITHUB_STEP_SUMMARY`.
- **Header scoping:** `header-origins` is now **required** whenever `headers` is non-empty (no default origins for secret headers).
- **Output injection hardening:** single `escapePageText()` helper escapes all page-derived strings in PR comments and summaries (HTML brackets, backticks, pipes, `![` image syntax, `@mentions`, hidden marker spoofing, control characters, length cap).
- **`SEC-03` digest pinning:** pinned both `FROM` stages in `docker/runner.Dockerfile` by immutable `@sha256:` index digest. Documented a rootless helper-container design in `docs/design/rootless-runner.md`.
- **`SEC-05` & recipe hardening:** added `pull_request_target` warning and hardened `README.md` `deployment_status` / `vercel[bot]` snippets (`user.login` + `user.type == "Bot"`, host allowlist check, `env:`-only passing).

### Fixed

- **`COR-01`:** raised Mann-Whitney exact conditional permutation DP threshold from `N <= 20` to `N <= 40` (benchmarked `~11.6 ms` at `20v20` no ties).
- **`COR-02`:** `evaluateTargetHealthAcrossPasses()` checks target health across **every** counted pass of both sides, marking `UNMEASURABLE` if any pass returns non-2xx, changes final origin, or drops below `200 B`.
- **`COR-03`:** `aggregateMetric()`, `evaluateMetricVerdict()`, and `buildCompareMetricRow()` exclude and count `NaN`/`Infinity` and fail closed to `NO_VERDICT` (never `UNCHANGED`).
- **`COR-04`:** `evaluateCpuThrottlePass()` compares unrounded slowdown ratios against the tolerance band.
- **`COR-05`:** `createCdpTransferTracker` clears `seenUrlByRequestId` on `Network.loadingFailed`.
- **`FM-01`:** `upsertComment()` falls back cleanly on `403`, `404`, and `422`, retries `429`/secondary rate limits once honoring `Retry-After` (capped at `60 s`), preserves the comparison `verdict` output, and emits `comment-status`.
- **`FM-02`:** all Docker containers launch with `--rm` and `--label vitaltest.run=<id>`, networks get `--label vitaltest.run=<id>`, and startup sweeps VitalTest-labelled orphans older than `6 h`.
- **`HLTH-02`:** replaced stale `tier3-patchy-4g` references in `.github/workflows/runner-verification.yml` with `india-4g-p20-lossy`.

## 0.2.2 (unreleased)

### Fixed

- **Issue #3 (`srcdoc` iframe transfer mismatch):** `packages/runner/src/collect/nodeMetrics.ts` now matches `Network.loadingFinished` events against prior `Network.requestWillBeSent` events (and skips non-network schemes and blocked URLs), aligning CDP and HAR byte accounting for pages with inline `<iframe srcdoc="...">` widgets such as Netlify's HUD drawer while keeping `reconcileTransfer()` as the safety net.
- **URL mode `base-ref` honesty:** in URL mode, `base-ref` is no longer auto-populated from `pull_request.base.sha` unless passed explicitly, because `base-url` measures the live site as served at run time.

### Added

- **Plain-word `UNVERIFIED` bytes explanation:** PR comments now explain under the verdict table why `Transferred bytes` has no verdict (which side mismatched, median unattributed KB gap, and unmatched URLs when known).
- **Preview-platform request blocking:** new Action inputs `block-requests` (multiline URL globs) and `block-defaults` (default `true`, verified Netlify HUD and Vercel Toolbar feedback patterns only) plus CLI flags `--block-pattern` / `--no-block-defaults`. Blocked requests are excluded consistently on both CDP and HAR sides and reported in the PR comment.
- **Target health guard (`UNMEASURABLE`):** flags non-2xx HTTP status, cross-site redirects, empty/`<200 B` documents, and asymmetric redirects as `UNMEASURABLE` (no verdicts, exit `0`), and warns (non-blocking) on differing titles or auth-wall titles even on HTTP 200. Target status, final URL, size, and title appear in the PR comment's `Target health` details.
- **Relative flow URLs & strict validation:** flows support relative `goto` paths (e.g. `"/shop?a=1"`), reject userinfo (`user:pass@host`) and protocol-relative `//` URLs, and fail validation if an absolute `goto` step uses a different origin than the first `goto` step.
- **Integrations documentation** in `README.md` covering Vercel/Netlify `deployment_status`, `vercel[bot]` comment fallback, protected previews, and `base-url` semantics.

## 0.2.1 (unreleased)

### Fixed

- **URL mode flow rewriting:** cleared the port when rewriting a flow's `goto` URL (`hostname` + `port` instead of `host`), so URL mode no longer inherits `:8080` or another explicit port from a flow's `goto` URL when the target URL uses the default port.

## 0.2.0 (unreleased)

### Breaking changes

- **Preset schema upgraded to v2** with per-field provenance (`{ basis: "data" | "assumption", source, notes }`). `verified` is now derived (`true` only when every network field has `basis: "data"`). Legacy `schemaVersion: 1` preset files (such as custom `preset-file` inputs and study fixtures) are still accepted via an adapter that marks every field as `assumption` and emits a warning.
- **Removed legacy placeholder presets:** `tier2-jio-peak`, `tier3-patchy-4g`, and `budget-android-floor`. These used unverified placeholder values with 1–3% packet loss that produced noisy or suppressed verdicts.
- **Shipped new presets** derived from `pipelines/trai/output/summary.json` (cleaned pooled percentiles, rounded to integers):
  - `india-4g-p20` (new default; verdict-capable)
  - `india-4g-p10` (verdict-capable)
  - `india-4g-p50` (verdict-capable)
  - `india-4g-p20-lossy` (resilience-only; no verdicts)

### Added

- Action `preset` input is now optional and defaults to `india-4g-p20`. Unknown preset names list valid built-in names in the neutral PR comment.
- PR comment **Assumptions & limits** footer now lists per-field provenance (`data` vs `assumption`) and appends the verbatim TRAI attribution whenever any field's source starts with `TRAI`.
- Interactive demo site (`demo/site`) with client-side search and add-to-cart, multi-step flow (`demo/flows/search-add.json`), and ready-to-apply regression patches (`demo/regressions/*.patch`).
- `flow` path resolution in the Action orchestrator now resolves strictly relative to `GITHUB_WORKSPACE` and rejects paths outside the workspace.
