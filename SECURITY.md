# Security Policy

## Reporting a vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Report vulnerabilities privately using **GitHub Private Vulnerability Reporting** in this repository's **Security** tab (**Security → Advisories → Report a vulnerability**). Include reproduction steps, affected commit/version, and any suggested fix if available.

## Supported versions

| Version | Supported |
|---|---|
| Latest tagged release (`v0.x`) | Yes |
| `main` (unreleased) | Best effort |
| Older tags | No |

## Threat model & security controls

### What leaves the runner
VitalTest sends **no telemetry, source code, metrics, or HAR files** to any VitalTest server. The only outbound network calls made during an Action run are:
1. Requests to the target URL(s) under test (or isolated sibling static containers on a per-run Docker bridge network in static mode).
2. GitHub API requests (using the caller-provided token) to upsert the advisory PR comment.

### Header handling & redaction
- Secret headers passed via the `headers` input are masked immediately with `::add-mask::`.
- Headers are passed into the runner container via a temporary `0600` `--env-file` (base64-encoded single-line JSON `VITALTEST_HEADERS_B64`), never as CLI arguments and never echoed to logs. The temporary file is removed in `finally`.
- Playwright applies injected headers only to requests whose origin is in `header-origins`. **`header-origins` is required whenever `headers` is set** (no default origins are allowed for secret headers). Because Playwright's `route.continue()` does not re-fire on server-side redirect hops (and Chromium would otherwise forward custom headers across a 302 to a third-party origin), requests to `header-origins` are fetched with `maxRedirects: 0`: same-origin redirects follow within `header-origins`, while cross-origin redirects are handed back to Chromium without the custom headers.
- **HAR minimization & redaction** run immediately after `context.close()` (before reconciliation, moving to `invalid/`, or upload):
  - `minimizeHarObject()` strips ALL request/response headers, cookies, `postData`, response `content` text, `queryString` arrays, and `redirectURL` query strings, retaining only method, redacted URL, status, resourceType, mimeType, sizes (including `_transferSize`), and timings.
  - `redactHarObject()` runs as a second defense-in-depth layer over the minimized HAR, and `redactSecretsText()` scrubs `compare-error.json`, `compare.json`, `compare.md`, logs, and PR comments (standard auth/cookie header names, caller-supplied header names/values, and sensitive query parameters).
  - Document titles are **omitted from PR comments and `compare.json` by default**. When `show-titles: true` is set, truncated (80-char), escaped titles appear only in `$GITHUB_STEP_SUMMARY`.
  - Caveat: arbitrary secrets echoed inside visible page text (not supplied via `headers`) or inside unlisted metadata fields are not automatically recognized; do not point VitalTest at authenticated pages that print raw secrets into URLs or error text.
- HAR uploads are **disabled by default** (`upload-har: false`).

### Target SSRF protection (`SEC-01`)
- Before launching containers in URL mode, `run-action.ts` resolves all `A` and `AAAA` DNS records for `base-url`, `head-url`, and flow `goto` URLs and rejects loopback (`127/8`, `::1`), link-local (`169.254/16`, `fe80::/10`), private (`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`), CGNAT (`100.64/10`), unspecified (`0.0.0.0`, `::`), IPv4-mapped IPv6 (`::ffff:*`), multicast/reserved ranges, decimal/octal/hex IPv4 encodings, trailing-dot forms, and known cloud metadata hostnames (`metadata.google.internal`, `metadata.goog`, `metadata.azure.internal`, `metadata.aws.internal`, `localhost`).
- Inside the runner, the final document origin after redirects and `response.serverAddr()` are re-checked and warned if they fall in a blocked range.
- **What this does NOT stop:** DNS checks cannot prevent **DNS rebinding (TOCTOU)** where an attacker-controlled DNS server returns a public IP during preflight validation and switches to a private/metadata IP when Chromium connects. On self-hosted runners with access to internal networks or cloud metadata endpoints, isolate the runner network externally (e.g. egress firewall / IMDSv2 hop-limit `1`).
- Set `allow-private-targets: true` only when you intentionally trust the target and runner environment.

### No shell interpolation
- `apps/action/action.yml` passes every user input to Node strictly through environment variables (`env:`). No `run:` step contains `${{ ... }}` expressions for inputs.
- `apps/action/src/run-action.ts` invokes every subprocess with `spawn(cmd, argsArray, { shell: false })`.
- URL inputs are validated with Zod and limited to `http:` and `https:` (`file:`, `data:`, and `javascript:` are rejected).
- The bundled static server (`packages/runner/bin/static-server.mjs`) rejects `..`, percent-encoded/double-encoded traversal, backslashes, null bytes, residual `%`, and symlinks resolving outside the served directory.

### Container isolation & capabilities
- VitalTest **never** uses `--network host`. Every run creates a dedicated Docker bridge network (`vitaltest-<runId>`) and removes all containers and the network in `finally` (and on `SIGINT`/`SIGTERM`).
- The runner container drops all Linux capabilities and adds back only what `tc netem` / `ifb` require:
  `--cap-drop ALL --cap-add NET_ADMIN --security-opt no-new-privileges`.
- `NET_ADMIN` is required inside the container namespace only to configure `tc qdisc` / `tc filter` / `ifb0` for kernel-level network shaping.
- Dropping `CAP_DAC_OVERRIDE` blocks container `UID 0` from writing into a bind-mounted host directory owned by a non-root UID (such as `1000:1000`, mode `0775`). Rather than granting `CAP_DAC_OVERRIDE`, VitalTest creates a dedicated per-run output directory with mode `0777` (the `0600` secret header `--env-file` lives in a separate `0700` temp directory, never inside `outDir`).
- In release mode (`image-mode: pinned`), the runner image is pulled and executed by immutable **SHA-256 digest** from `apps/action/image-digest.json`.

### Fork PR behaviour
- Use `on: pull_request` (never `pull_request_target` with untrusted PR code).
- Read-only tokens on fork PRs return HTTP `403` when posting PR comments (and `404`/`422`/`429` can occur on restricted repos or rate limits). VitalTest retries rate limits (`429` / secondary rate limit) once respecting `Retry-After` (capped at `60 s`), then falls back to writing the full report and a one-line notice to `$GITHUB_STEP_SUMMARY`, sets `comment-status=fallback-summary`, preserves the comparison `verdict`, and exits `0`.
- Upsert logic paginates PR comments and edits **only** a comment containing `<!-- vitaltest-pr-report -->` authored by the token's own identity; foreign comments containing the marker are never modified.
