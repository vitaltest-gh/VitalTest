# Architecture

VitalTest is a pre-merge web performance runner and advisory GitHub Action that compares `base` and `head` in the **same CI job**, alternating passes in ABBA order under Dockerized Playwright and kernel-level network shaping (`tc netem`).

## Repository layout

```text
apps/
  action/          # Composite GitHub Action (action.yml), esbuild bundle (dist/),
                   # orchestrator (run-action.ts), PR comment renderer (render.ts),
                   # LCP attribution (lcpAttribution.ts), idempotent upsert (comment.ts)
packages/
  presets/         # Zod-validated network/device presets (loadPreset, listPresets)
  runner/          # Playwright harness, shaping, probes, HAR redaction, resourceDiff,
                   # statistical tests, CLI (vitaltest run / compare), static-server.mjs
docker/
  runner.Dockerfile  # Pinned Playwright + Node 24.24.0 + iproute2 + ffmpeg
demo/
  site/            # Static dogfood site used by .github/workflows/demo-pr.yml
fixtures/          # Deterministic test site, flows, and calibration/flake preset files
pipelines/
  trai/            # Offline reproducible TRAI MySpeed aggregation pipeline (GODL)
scripts/           # Offline study, summary, replay, and image-pin verification scripts
```

## Paired comparison design

Cross-job runs show large CPU-bound timing shifts across runner hardware models (see README). Therefore, `vitaltest compare` measures `base` and `head` inside the **same job** on an alternating **ABBA** schedule:

1. One discarded warmup pass per side.
2. Initial pairs (default `3` per side) in fresh browser contexts with interleaved same-origin unthrottled CPU baseline probes.
3. Per-pass CPU throttle verification (`pre` and `post` probes) with capped retries (`MAX_CPU_THROTTLE_RETRIES = 5`); invalid attempts' HARs are moved to `invalid/` after redaction.
4. **Confirm-on-flag:** if any verdict metric crosses its practical rule (`relThreshold` AND `absFloor`), `+3` extra alternating pairs run. Final verdicts require both the practical rule on all combined passes and two-sided exact Mann-Whitney U separation (`p < 0.05` on midranks).
5. Lossy presets (`>1%` packet loss) run in `resilience` mode (min/median/max only, no verdicts).
6. If either side lacks enough valid passes (round 1 or confirm round), every verdict metric is marked `Inconclusive`.

## Metrics

- **LCP:** last `largest-contentful-paint` entry before page settle, plus a 5-part informational breakdown (`ttfbMs`, `resourceLoadDelayMs`, `requestQueueMs`, `resourceLoadDurationMs`, `elementRenderDelayMs`) and raw `PerformanceResourceTiming` timestamps.
- **TBT (lab):** sum of `max(0, duration - 50)` over `longtask` entries after FCP (excluding CPU probe windows). Lab approximation, not INP.
- **Click-to-paint (scripted):** time from capture-phase click dispatch to double-`requestAnimationFrame` after the first DOM mutation (5 s timeout). Lab proxy for INP.
- **JS heap peak (MB):** max `JSHeapUsedSize` from periodic CDP `Performance.getMetrics` sampling (`100 ms` interval).
- **Total transferred (KB):** encoded transfer bytes from CDP `Network.loadingFinished`, reconciled non-destructively against Playwright HAR `_transferSize` (skipping `blob:`, `data:`, `about:`, `file:`, `chrome-extension:`).

## Network isolation & shaping probe

Every Action run creates an isolated Docker bridge network (`vitaltest-<runId>`)—never `--network host`:

- **Static mode:** starts `base` and `head` containers running `packages/runner/bin/static-server.mjs` (read-only mount, no compression, traversal-safe).
- **Probe sidecar:** starts a `probe` container serving a deterministic incompressible 3 MiB file at `/__vitaltest/probe.bin` so RTT/throughput verification is independent of the target site.
- **Runner container:** runs with `--cap-drop ALL --cap-add NET_ADMIN --security-opt no-new-privileges`, preset `--memory`/`--cpus`, and `tc netem` + `ifb0` shaping. If `netem` is unavailable under `shaping: auto`, the runner falls back to `cdp-emulation` and labels it explicitly.

## Request-level diff & LCP attribution

- `resourceDiff` parses valid passes' HAR files, maps requests matching each side's final post-redirect `documentOrigin` to logical origin `"(site)"` (keeping third-party hosts distinct), takes per-side median transfer bytes (missing = `0`), and surfaces up to 10 rows with `|Δ| >= 1 KB`.
- `lcpAttribution` renders `"Where the LCP change comes from"` when LCP is flagged, sorting the 5 sub-part median deltas and naming the largest as `"the largest contributor"` (never `"cause"`).

## Security & redaction pipeline

See [`SECURITY.md`](./SECURITY.md) for the full threat model. Headers pass through `::add-mask::` and a `0600` temp `--env-file` (`VITALTEST_HEADERS_B64`), apply only to allowed origins, and are scrubbed from HARs immediately after `context.close()`, error artifacts, JSON/Markdown outputs, and logs.
