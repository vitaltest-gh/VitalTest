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
- Playwright applies injected headers only to requests whose origin is in `header-origins` (defaults strictly to the base and head document origins). Note: custom headers on a server-side HTTP 302 redirect to a third-party origin should be guarded on the server side; Chromium strips `Authorization` automatically on cross-origin redirects.
- Redaction runs across HAR files **immediately after `context.close()`** (before reconciliation, moving to `invalid/`, or upload), `compare-error.json`, `compare.json`, `compare.md`, logs, and PR comments:
  - Request/response headers named `authorization`, `cookie`, `set-cookie`, `proxy-authorization`, `x-api-key`, `x-auth-token`, plus every caller-supplied header name.
  - All HAR cookie values.
  - Query parameters whose key matches `key`, `token`, `secret`, `auth`, `sig`, `signature`, or `password`.
  - Exact occurrences of supplied secret header values and token strings.
- HAR uploads are **disabled by default** (`upload-har: false`).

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
- Read-only tokens on fork PRs return HTTP `403` when posting PR comments. VitalTest catches `403`, writes the full report and a one-line notice to `$GITHUB_STEP_SUMMARY`, and exits `0`.
- Upsert logic paginates PR comments and edits **only** a comment containing `<!-- vitaltest-pr-report -->` authored by the token's own identity; foreign comments containing the marker are never modified.
