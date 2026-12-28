# Changelog

All notable changes to VitalTest are documented in this file.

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
