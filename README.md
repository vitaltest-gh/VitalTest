# VitalTest

**Advisory pre-merge web performance testing for slow mobile networks.**

VitalTest runs your PR's base and head side by side in the **same GitHub Actions job**, inside Dockerized Chromium with kernel-level network shaping (`tc netem`) and per-pass CPU throttling verification, and posts a single updating PR comment showing raw metrics, which requests changed, and which LCP sub-parts drove the shift.

No 0–100 scores. No predictions or models. Advisory only—it never blocks merging by default.

## Quick start

Pin third-party actions and VitalTest by full commit SHA (replace `<vitaltest-commit-sha>` with the full SHA of a [release tag](./RELEASING.md)):

```yaml
on: pull_request
permissions: { pull-requests: write, contents: read }
jobs:
  vitaltest:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: vitaltest-gh/VitalTest/apps/action@<vitaltest-commit-sha>
        with:
          base-url: https://prod.example.com/
          head-url: https://preview.example.com/
          flow: demo/flows/search-add.json
          preset: india-4g-p20
```

`preset` is optional and defaults to `india-4g-p20` when neither `preset` nor `preset-file` is provided. `flow` is also optional (when omitted, VitalTest runs a one-step page load) and resolves relative to the caller repository (`GITHUB_WORKSPACE`).

> **Security (`SEC-05`):** Always trigger VitalTest with `on: pull_request` (or a vetted `deployment_status` workflow), **never** `on: pull_request_target` with untrusted PR code or PR-controlled inputs.

For static sites, check out base and head into separate folders and pass `base-dir` / `head-dir` instead of URLs (see [`.github/workflows/demo-pr.yml`](./.github/workflows/demo-pr.yml)).

## Presets

Built-in presets use schema v2 with **per-field provenance** (`basis: "data" | "assumption"`). Bandwidth figures in `india-4g-p10`, `india-4g-p20`, and `india-4g-p50` are rounded integers from [`pipelines/trai/output/summary.json`](./pipelines/trai/output/summary.json) (TRAI MySpeed, Feb–Mar 2025, 8 non-metro circles × 3 operators, cleaned pooled percentiles, GODL). RTT, jitter, packet loss, and device limits are **assumptions** because legacy TRAI MySpeed CSV exports do not publish them.

| Preset | Download / Upload | RTT | Jitter / Loss | CPU / Limits | Data vs assumption | Regime |
|---|---|---:|---|---|---|---|
| `india-4g-p20` (**default**) | `4087 / 802 kbps` | `150 ms` | `0 ms / 0%` | `4x` / `2048 MB`, `2` CPUs | DL/UL: **data** (TRAI P20); RTT, jitter, loss, device: **assumption** | Verdict-capable |
| `india-4g-p10` | `1850 / 323 kbps` | `150 ms` | `0 ms / 0%` | `4x` / `2048 MB`, `2` CPUs | DL/UL: **data** (TRAI P10); RTT, jitter, loss, device: **assumption** | Verdict-capable |
| `india-4g-p50` | `12790 / 3671 kbps` | `150 ms` | `0 ms / 0%` | `4x` / `2048 MB`, `2` CPUs | DL/UL: **data** (TRAI P50); RTT, jitter, loss, device: **assumption** | Verdict-capable |
| `india-4g-p20-lossy` | `4087 / 802 kbps` | `150 ms` | `30 ms / 3%` | `4x` / `2048 MB`, `2` CPUs | All fields: **assumption** (bandwidth borrowed from P20; loss/jitter assumed) | Resilience-only (no verdicts) |

> **Breaking change in `0.2.0`:** legacy placeholder presets `tier2-jio-peak`, `tier3-patchy-4g`, and `budget-android-floor` were removed. See [`CHANGELOG.md`](./CHANGELOG.md).

### Custom presets (`preset-file`)

Pass `preset-file: path/to/custom-preset.json` (mutually exclusive with `preset`) to test your own network profile. Files must use `schemaVersion: 2` with per-field provenance (legacy `schemaVersion: 1` files are still accepted through an adapter that marks every field as `"assumption"` and emits a warning):

```json
{
  "schemaVersion": 2,
  "name": "my-custom-4g",
  "description": "Custom team profile",
  "network": {
    "downloadKbps": 5000,
    "uploadKbps": 1500,
    "rttMs": 100,
    "jitterMs": 0,
    "packetLossPct": 0
  },
  "device": { "cpuSlowdown": 4, "memoryMb": 2048, "cpus": 2 },
  "provenance": {
    "network": {
      "downloadKbps": { "basis": "assumption", "source": "", "notes": "team target" },
      "uploadKbps": { "basis": "assumption", "source": "", "notes": "team target" },
      "rttMs": { "basis": "assumption", "source": "", "notes": "team target" },
      "jitterMs": { "basis": "assumption", "source": "", "notes": "none applied" },
      "packetLossPct": { "basis": "assumption", "source": "", "notes": "none applied" }
    },
    "device": {
      "cpuSlowdown": { "basis": "assumption", "source": "", "notes": "runner CPU multiplier" },
      "memoryMb": { "basis": "assumption", "source": "", "notes": "container limit" },
      "cpus": { "basis": "assumption", "source": "", "notes": "container quota" }
    }
  }
}
```

Any field marked `"basis": "data"` must provide a non-empty `source`. A preset is derived as `verified` only when every `network` field has `"basis": "data"`.

## Example PR comment

Captured from a pre-`v0.2.0` Docker + `tc netem` static-mode fixture run (`apps/action/fixtures/static-hero-regression.md`, preset `c1-rate-latency`). Current `india-4g-*` presets display per-field **data** vs **assumption** provenance lines and the verbatim TRAI attribution in the footer:

<details open>
<summary><strong>Rendered PR comment preview</strong></summary>

### VitalTest: Possible regression: Transferred bytes +251.4 KB (+310.8%), LCP +576.0 ms (+52.1%)

**Run:** base static build of [`38af117`](https://github.com/org/demo/commit/38af117000000000000000000000000000000000) · head static build of [`abcdef0`](https://github.com/org/demo/commit/abcdef0000000000000000000000000000000000) · flow `page load` · preset `c1-rate-latency` · [workflow run](https://github.com/org/demo/actions/runs/12345) · 2026-12-26 19:16:49 UTC

Advisory only — this report does not block merging.

| Metric | Base median | Head median | Δ abs | Δ % | Verdict | Flags at | p-value | Base min–max | Head min–max |
|---|---:|---:|---:|---:|---|---|---:|---|---|
| LCP | 1106.0 ms | 1682.0 ms | +576.0 ms | +52.1% | Possible regression | >10% and >50 ms | 0.0022 | 1052.0–1140.0 ms | 1624.0–1720.0 ms |
| FCP | 580.0 ms | 584.0 ms | +4.0 ms | +0.7% | No significant change | >10% and >50 ms | 0.9697 | 572.0–612.0 ms | 536.0–636.0 ms |
| TBT (lab) | 0.0 ms | 0.0 ms | +0.0 ms | +0.0% | No significant change | >10% and >50 ms | 1.0000 | 0.0–0.0 ms | 0.0–0.0 ms |
| Transferred bytes | 80.9 KB | 332.3 KB | +251.4 KB | +310.8% | Possible regression | >5% and >5 KB | 0.0022 | 80.9–80.9 KB | 332.3–332.3 KB |

#### Where the LCP change comes from

**Resource load duration** (+555.0 ms: 569.1 ms → 1124.2 ms) was the largest contributor among the LCP sub-parts.

| Sub-part | Base median | Head median | Δ |
|---|---:|---:|---:|
| Resource load duration (largest contributor) | 569.1 ms | 1124.2 ms | +555.0 ms |
| Resource load delay | 27.6 ms | 24.8 ms | -2.8 ms |
| Request queue | 161.4 ms | 159.3 ms | -2.1 ms |
| Element render delay | 10.4 ms | 11.4 ms | +1.0 ms |
| TTFB | 335.5 ms | 336.3 ms | +0.8 ms |

<details open>
<summary>What changed in requests (1)</summary>

| Request | Type | Change | Base median | Head median | Δ |
|---|---|---|---:|---:|---:|
| `GET /hero.bmp` | image | larger | 78.2 KB | 329.6 KB | +251.4 KB |

_Grouped by method + path; the page's own origin is treated as the same site on both sides (moved resources appear as removed + new; query string dropped). Per-side median across valid passes (base=6, head=6); missing entries count as 0. Entries without sizes and non-network schemes (blob:, data:, etc.) are ignored. Showing up to 10 rows with |Δ| >= 1 KB._

</details>

**Environment:** shaping=`netem` · CPU slowdown: requested `4x`, effective median base `3.71x`, head `3.97x` · invalid passes replaced: `5` (base 2, head 3) · CPU: `13th Gen Intel(R) Core(TM) i5-13450HX` · preset: `c1-rate-latency`.

<details>
<summary>Informational metrics &amp; LCP diagnostics</summary>

| Metric | Key | Base median | Head median | Δ abs | Δ % | Base min–max | Head min–max |
|---|---|---:|---:|---:|---:|---|---|
| Long task count | `longTaskCount` | 0 count | 0 count | +0 | n/a | 0–0 | 0–0 |
| Long task total | `longTaskTotalMs` | 0.0 ms | 0.0 ms | +0.0 ms | n/a | 0.0–0.0 ms | 0.0–0.0 ms |
| JS heap peak | `jsHeapPeakMb` | 1.5 MB | 1.6 MB | +0.1 MB | +3.9% | 1.5–1.7 MB | 1.5–1.7 MB |

**LCP breakdown (medians, informational only)**

| Side | TTFB | Resource load delay | Request queue | Resource load duration | Element render delay | Distinct elements | Changed passes |
|---|---:|---:|---:|---:|---:|---:|---:|
| base | 335.5 ms | 27.6 ms | 161.4 ms | 569.1 ms | 10.4 ms | 1 | 0 |
| head | 336.3 ms | 24.8 ms | 159.3 ms | 1124.2 ms | 11.4 ms | 1 | 0 |

- Base LCP element(s): `IMG#hero-img (/hero.bmp)`
- Head LCP element(s): `IMG#hero-img (/hero.bmp)`

</details>

<details>
<summary>How to read this</summary>

- **Advisory only:** this report does not block merging in v1.
- **Design:** 6 counted pass(es) per side (base/head), measured in alternating ABBA order inside the same job.
- **Confirm round:** Yes (+3 extra alternating pairs were run after round 1).
- **Separation threshold (alpha):** `0.05` (Mann-Whitney U test on combined passes after confirm round).
- **Low-loss boundary:** `1%` packet loss (above this is resilience-only, no verdicts).

**Rule parameters from `compare.json`:**
- LCP (`lcpMs`): relative > `10%` and absolute > `50 ms`
- FCP (`fcpMs`): relative > `10%` and absolute > `50 ms`
- TBT (lab) (`tbtMs`): relative > `10%` and absolute > `50 ms`
- Transferred bytes (`totalTransferredKb`): relative > `5%` and absolute > `5 KB`

**LCP breakdown definitions (informational only):**
- **TTFB:** `navigation.responseStart`.
- **Resource load delay:** `max(0, resource.startTime - TTFB)` (discovery/parse delay; note `web-vitals` `onLCP` folds queueing into `resourceLoadDelay` when `Timing-Allow-Origin` exposes `requestStart`).
- **Request queue:** `max(0, effectiveRequestStart - resource.startTime)` where `effectiveRequestStart = requestStart || startTime` (connection/stream queueing; `0` when `requestStart` is unavailable).
- **Resource load duration:** `max(0, resource.responseEnd - effectiveRequestStart)` (matches `web-vitals` `onLCP` fallback when `requestStart` is `0`).
- **Element render delay:** `max(0, LCP - resource.responseEnd)` (or `LCP - TTFB` for text LCP).
- HAR timings are **not** guaranteed to agree with these parts: Playwright's HAR omits `timings.blocked` and folds pre-`requestStart` queueing into `timings.receive`.

</details>

<details>
<summary>Warnings (7)</summary>

- Replaced invalid passes due to CPU throttle verification/crash (base retries=2, head retries=3).
- Preset "c1-rate-latency" uses unverified placeholder values (provenance.verified=false).
- base attempt 1 (initial): INVALID PASS (base slot 1, excluded): Pre-flow effective CPU slowdown 1.06x outside [2.8x, 5.6x] for requested 4x.
- head attempt 1 (initial): INVALID PASS (head slot 1, excluded): Pre-flow effective CPU slowdown 1.12x outside [2.8x, 5.6x] for requested 4x.
- base attempt 3 (initial): INVALID PASS (base slot 2, excluded): Post-flow effective CPU slowdown 1.04x outside [2.8x, 5.6x] for requested 4x.
- head attempt 4 (initial): INVALID PASS (head slot 3, excluded): Pre-flow effective CPU slowdown 1.19x outside [2.8x, 5.6x] for requested 4x.
- head attempt 7 (confirm): INVALID PASS (head slot 5, excluded): Post-flow effective CPU slowdown 2.64x outside [2.8x, 5.6x] for requested 4x.

</details>

---

**Assumptions & limits:** preset `c1-rate-latency` (origin: `custom`) · limits: `2048 MB` RAM, `2` CPUs · target: `4087 kbps` down, `150 ms` RTT.
The network numbers in this preset are assumptions or placeholders, not values measured from public data.
Does **not** emulate real Android device thermal throttling or OEM memory killers; CPU slowdown is a multiplier on the runner CPU, so CPU-bound timings vary with host speed. TBT (lab) and scripted click-to-paint are lab proxies for INP, not INP itself.

</details>

## Action inputs

| Input | Required | Default | Description |
|---|---|---|---|
| `base-url` | No | _(empty)_ | Base http(s) URL (mutually exclusive with base-dir/head-dir). |
| `head-url` | No | _(empty)_ | Head http(s) URL (mutually exclusive with base-dir/head-dir). |
| `base-dir` | No | _(empty)_ | Static directory for base version (mutually exclusive with base-url/head-url). |
| `head-dir` | No | _(empty)_ | Static directory for head version (mutually exclusive with base-url/head-url). |
| `flow` | No | _(empty)_ | Optional flow JSON path in caller repo (default: one-step goto). |
| `preset` | No | `india-4g-p20` | Built-in preset name from `@vitaltest/presets` (defaults to `india-4g-p20` when neither `preset` nor `preset-file` is set). |
| `preset-file` | No | _(empty)_ | Path to a custom preset JSON file. |
| `pairs` | No | `3` | Initial number of alternating ABBA pairs (default 3). |
| `shaping` | No | `auto` | Shaping mode: auto \| netem \| cdp \| none. |
| `headers` | No | _(empty)_ | Multiline secret HTTP headers ('Name: value'), applied only to header-origins. |
| `header-origins` | No | _(empty)_ | Comma-separated http(s) origins allowed to receive headers (**required** when `headers` is set; no default origins are allowed for secret headers). |
| `allow-private-targets` | No | `false` | Allow targeting private, loopback, link-local, or cloud-metadata IP ranges (`true`/`false`; only enable for trusted internal targets). |
| `show-titles` | No | `false` | Show truncated (80-char), escaped document titles in the job step summary only (never in PR comments). |
| `block-requests` | No | _(empty)_ | Optional multiline URL glob patterns to block on both sides before navigation (in addition to built-in defaults unless `block-defaults` is `false`). |
| `block-defaults` | No | `true` | Whether to enable verified built-in preview-platform request blocking patterns (`true`/`false`). |
| `github-token` | No | `${{ github.token }}` | GitHub token used to upsert the advisory PR comment. |
| `comment` | No | `true` | Whether to post/update the PR comment (true/false). |
| `show-urls` | No | _(empty)_ | Whether to display tested URLs and origins in the comment (defaults to true for private repos, false for public). |
| `upload-reports` | No | `true` | Whether to upload compare.json and compare.md as workflow artifacts (true/false). |
| `upload-har` | No | `false` | Whether to upload redacted HAR files as workflow artifacts (true/false). |
| `base-ref` | No | _(empty)_ | Optional base git ref/SHA (defaults to pull_request.base.sha from event). |
| `head-ref` | No | _(empty)_ | Optional head git ref/SHA (defaults to pull_request.head.sha from event). |
| `max-minutes` | No | `20` | Maximum wall-clock runtime in minutes before VitalTest kills the runner, cleans up, posts a neutral notice, and exits 0. |
| `image-mode` | No | _(empty)_ | Runner image mode: pinned \| local (defaults to pinned when apps/action/image-digest.json exists, else local). |

## Outputs

| Output | Description |
|---|---|
| `verdict` | `UNCHANGED`, `REGRESSION`, `IMPROVEMENT`, `UNCONFIRMED`, `INCONCLUSIVE`, `UNMEASURABLE`, `RESILIENCE_ONLY`, or `ERROR`. |
| `comment-url` | URL of the created/updated PR comment, if posted. |
| `comment-status` | Status of PR comment publishing (`created`, `updated`, `fallback-summary`, `skipped`, `dry-run`, or `error`). |

## Integrations

### Built-in blocked preview-platform requests

When `block-defaults` is `true` (default), VitalTest aborts these verified preview-platform widget requests on **both** sides before navigation so they do not skew byte totals or create asymmetric `srcdoc` frames. Blocked requests are excluded from both CDP and HAR totals and from the request diff.

| Pattern | Vendor | Verified source |
|---|---|---|
| `**/.netlify/scripts/hud*` | Netlify Drawer | Observed directly in [Issue #3](https://github.com/vitaltest-gh/VitalTest/issues/3) (`/.netlify/scripts/hud?variant=public`) |
| `https://vercel.live/_next-live/feedback/*` | Vercel Toolbar | [Vercel Toolbar CSP docs](https://vercel.com/docs/vercel-toolbar/managing-toolbar#content-security-policy) (`feedback.js`) |

Pass `block-defaults: false` to disable these defaults, or add custom multiline glob patterns via `block-requests`.

### What `base-url` means in URL mode

In URL mode (`base-url` + `head-url`), `base-url` measures the **live site as served at run time** (for example, production). VitalTest does **not** claim a base commit SHA in the PR comment unless you pass `base-ref` explicitly. (In static mode, `base-ref` defaults to `pull_request.base.sha` from the GitHub event.)

### Preview URLs via `deployment_status` (Vercel & Netlify)

GitHub's [`deployment_status` event](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#deployment_status) fires when a deployment changes state. Per [Vercel for GitHub docs](https://vercel.com/docs/git/vercel-for-github), Vercel emits `deployment_status` events with the deployment URL in `github.event.deployment_status.target_url` and the deployed commit SHA in `github.event.deployment.sha`.

> **Note:** Netlify Deploy Preview `deployment_status` payloads are **unverified** in this repository—inspect `github.event` once in your own repo before relying on `target_url` for Netlify. Always validate `target_url` against an explicit hostname allowlist before passing it to `head-url`.

```yaml
on: deployment_status
permissions:
  pull-requests: write
  contents: read
jobs:
  vitaltest:
    if: github.event.deployment_status.state == 'success'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - id: find_pr
        env:
          GH_TOKEN: ${{ github.token }}
          REPO: ${{ github.repository }}
          COMMIT_SHA: ${{ github.event.deployment.sha }}
          TARGET_URL: ${{ github.event.deployment_status.target_url }}
        run: |
          if ! printf '%s' "$TARGET_URL" | grep -Eq '^https://[a-zA-Z0-9-]+\.vercel\.app(/|$)'; then
            echo "Rejected unexpected deployment target_url host" >&2
            exit 1
          fi
          PR_NUMBER="$(gh api "repos/${REPO}/commits/${COMMIT_SHA}/pulls" --jq '.[0].number // empty')"
          echo "pr=${PR_NUMBER}" >> "$GITHUB_OUTPUT"
          echo "url=${TARGET_URL}" >> "$GITHUB_OUTPUT"
      - uses: vitaltest-gh/VitalTest/apps/action@<vitaltest-commit-sha>
        if: steps.find_pr.outputs.pr != ''
        with:
          base-url: https://prod.example.com/
          head-url: ${{ steps.find_pr.outputs.url }}
          head-ref: ${{ github.event.deployment.sha }}
          flow: flows/critical.json
```

#### Fallback: polling the `vercel[bot]` PR comment

Some Vercel setups do not emit GitHub Deployments API (`deployment_status`) events and instead post the preview URL in a PR comment authored by `vercel[bot]`. In a `pull_request` workflow, filter on **both** `user.login` **and** `user.type == "Bot"`, validate the extracted URL against your host allowlist, and pass values via `env:` only (**unverified** on your specific Vercel project settings):

```yaml
- id: vercel_preview
  env:
    GH_TOKEN: ${{ github.token }}
    REPO: ${{ github.repository }}
    PR: ${{ github.event.pull_request.number }}
  run: |
    for i in $(seq 1 24); do
      URL="$(gh api "repos/${REPO}/issues/${PR}/comments" --jq '[.[] | select(.user.login == "vercel[bot]" and .user.type == "Bot") | .body] | last // empty' | grep -oE 'https://[a-zA-Z0-9-]+\.vercel\.app' | head -n 1 || true)"
      if [ -n "$URL" ] && printf '%s' "$URL" | grep -Eq '^https://[a-zA-Z0-9-]+\.vercel\.app$'; then
        echo "url=${URL}" >> "$GITHUB_OUTPUT"
        exit 0
      fi
      sleep 10
    done
    echo "Timed out waiting for vercel[bot] preview URL" >&2
    exit 1
```

### Protected previews

- **Vercel Deployment Protection:** Per [Vercel's Protection Bypass for Automation docs](https://vercel.com/docs/deployment-protection/methods-to-bypass-deployment-protection/protection-bypass-automation), pass your `VERCEL_AUTOMATION_BYPASS_SECRET` (stored as a GitHub Actions secret) via the `headers` input using `x-vercel-protection-bypass` (and optionally `x-vercel-set-bypass-cookie: true` for redirects/sub-navigations):
  ```yaml
  with:
    base-url: https://prod.example.com/
    head-url: ${{ github.event.deployment_status.target_url }}
    header-origins: ${{ github.event.deployment_status.target_url }}
    headers: |
      x-vercel-protection-bypass: ${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}
      x-vercel-set-bypass-cookie: true
  ```
- **Netlify:** Per [Netlify's password protection docs](https://docs.netlify.com/manage/security/secure-access-to-sites/password-protection/), dashboard-level site-wide password protection has no public static bypass header. If you need automated access, configure HTTP Basic Auth via [`_headers` (`Basic-Auth`)](https://docs.netlify.com/manage/routing/headers/) and pass an `Authorization: Basic <base64>` header from a GitHub secret (scoped to `header-origins`).

## How accurate is it?

All numbers below come from actual GitHub Actions runs recorded in this repository. They are **fixture-based, small samples**, and only one real public page has been tested so far—treat thresholds as unvalidated on arbitrary production apps.

- **Same-job vs cross-job:** TBT medians for the exact same code shifted across three runner CPU models (`805 ms`, `1208 ms`, `1518 ms`). That is why VitalTest compares base and head in the **same job**, alternating ABBA order.
- **CPU throttling verification:** On GitHub `ubuntu-latest` (`AMD EPYC 7763` and `9V45`), `20/20` trials landed in band for `4x` requested throttling (`3.93x–4.44x`). On a local VirtualBox VM, only `10–16/20` landed in band—so per-pass verification stays enabled as a safeguard.
- **A/A false positives (before Mann-Whitney separation):** On `Xeon 8573C` (`20` comparisons/condition), loss-free `c1` flagged `0/20`; `1%` loss `c4` flagged `4/20` in round 1 and `1/20` after confirm-on-flag. On one real page (`demoblaze.com`, `EPYC 7763`, `10` A/A comparisons), `3/10` produced final LCP verdicts before separation gating.
- **In-sample replay with Mann-Whitney separation (`α = 0.05`):** Replaying `160` stored comparisons cut `demoblaze.com` A/A verdicts from `3/10` to `0/10` and `1%` loss A/A from `1/20` to `0/20`, kept `c1` A/B detection unchanged, and reduced `1%` loss payload-LCP detection from `9/10` to `7/10`. Real-page **detection power** has **not** been measured yet.
- **A/B detection (fixture, `Xeon 6973P-C`, `10` comparisons/cell):** Caught click `+79.5 ms` and `+20.4 ms` (`10/10`), missed `+1.6 ms` (`0/10`); caught `+200 KB` payload LCP (`10/10`) and `+100 KB` bytes (`10/10`), missed `+51 KB` bytes (`4.9%` vs `5%` rule); caught `+1` fixed-work task TBT (`9/10`), missed half-task (`0/10`).

## Limits

- Needs a **Linux** runner with Docker and `sch_netem` / `ifb` kernel modules for `tc netem` (otherwise falls back to `cdp-emulation` without jitter/packet loss and labels the fallback clearly).
- Tests **public/container-reachable URLs or static build directories**—no direct localhost app startup yet.
- **Advisory only:** never blocks merges in v1; errors post a neutral notice and exit `0`.
- **Thresholds are not yet validated** across many real production sites.
- **Preset RTT, jitter, and packet loss are assumptions** (and presets stay derived-unverified until every network field has `basis: "data"`). Bandwidth percentiles in `india-4g-p10`, `india-4g-p20`, and `india-4g-p50` come from TRAI MySpeed (Feb–Mar 2025, GODL); see [`pipelines/trai/ATTRIBUTION.md`](./pipelines/trai/ATTRIBUTION.md).
- Under `3%` packet loss, LCP on a deterministic fixture swung `6.5 s – 18.6 s` (`cv = 0.45`). High-loss presets run in **resilience mode** (min/median/max only, no verdicts).
- Does **not** emulate real Android thermal throttling or OEM OOM tab kills. CPU slowdown is a multiplier on the runner CPU. TBT and scripted click-to-paint are lab proxies for INP, not INP itself.
- GitHub-hosted runners are typically in the US; distance to non-US origins adds latency.
- The runner container image is currently **`linux/amd64` only**.

## Security

See [`SECURITY.md`](./SECURITY.md) for the vulnerability reporting process, threat model, header handling/redaction, container capability hardening (`--cap-drop ALL --cap-add NET_ADMIN --security-opt no-new-privileges`), and fork PR behaviour.

## Documentation

- [`ARCHITECTURE.md`](./ARCHITECTURE.md) — system design, metrics, isolation, and diffing
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) — local development, Action bundling, and testing conventions
- [`RELEASING.md`](./RELEASING.md) — GHCR image publishing, digest pinning, and tagging
- [`SECURITY.md`](./SECURITY.md) — private disclosure and security controls

## License

Licensed under the [Apache License 2.0](./LICENSE). See [`NOTICE`](./NOTICE) for dataset attribution (TRAI MySpeed, GODL).
