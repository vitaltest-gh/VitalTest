# Contributing to VitalTest

Thank you for contributing. VitalTest is licensed under the [Apache License 2.0](./LICENSE).

## Requirements

- Node.js 24 LTS (see `.nvmrc`)
- `pnpm` 12.27.0 (pinned in root `package.json`)
- Linux with Docker, `sch_netem`, and `ifb` kernel modules if you want to verify kernel-level network shaping (`tc netem`) locally

## Local development

```bash
pnpm install
pnpm typecheck
pnpm test
```

Browser-gated tests:

```bash
RUN_BROWSER_TESTS=1 pnpm test
# Strict CPU throttle test (reliable on GitHub-hosted runners; noisy on VirtualBox VMs):
RUN_CPU_THROTTLE_TESTS=1 pnpm test
```

Running the Action orchestrator locally during development (uses `tsx`, no bundle needed):

```bash
apps/action/node_modules/.bin/tsx apps/action/src/run-action.ts
```

Rebuilding the committed single-file Action bundle (required whenever `apps/action/src/` changes):

```bash
pnpm --filter @vitaltest/action build
git diff --exit-code apps/action/dist
```

CI (`.github/workflows/check-action-bundle.yml`) fails pull requests if `apps/action/dist/run-action.js` is out of date.

## Engineering conventions

- TypeScript with `strict: true`, `noUncheckedIndexedAccess: true`, ESM.
- **Pin exact dependency versions** (no `^` or `~`). Pin Playwright and its Docker base image together.
- Validate all external inputs with Zod: CLI flags, preset JSON, flow files, and Action inputs.
- Keep `packages/runner` decoupled from GitHub and any database. It reads built-in presets via `loadPreset()` from `@vitaltest/presets`.
- Prefer pure functions for aggregation, statistical tests, attribution, HAR redaction, and comment rendering, backed by unit tests with hand-computed expectations.
- `tc netem` requires `--cap-add=NET_ADMIN`, `iproute2`, and the `ifb` kernel module on Linux. Never claim `netem` works without running it on real Linux.
- Never hardcode or log secrets. Redact headers, cookies, and sensitive query parameters before writing files or logs.
- Never interpolate GitHub Action inputs into shell `run:` strings; pass inputs through `env:` and invoke subprocesses with argument arrays (`shell: false`).
- Keep commits small and focused on one logical change.

## Honest reporting rules

- All metrics come from real Chromium runs; never predict or estimate load times.
- Preset values are treated as assumptions until `provenance.verified === true`.
- Always record `shapingMethod` (`netem`, `cdp-emulation`, or `none`) and effective CPU slowdown per pass.
- Use only commercially permissible public data sources (e.g., TRAI MySpeed under GODL, Google CrUX). Do not use datasets with non-commercial licenses.
