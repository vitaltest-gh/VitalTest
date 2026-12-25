# VitalTest

**Pre-merge web performance and mobile-resilience testing for real Indian networks and budget Android devices.**

> **Status: pre-alpha (Phase 1).** The runner is under active development. The GitHub Action, hosted API, and dashboard described below are planned, not built.

## Why

Most web apps are built and tested on fast laptops and office fiber. A large share of real users in Tier-2/3/4 India open them on low-end Android phones over congested, high-latency, lossy 4G. Pages that feel instant in development load slowly, freeze on tap, or break for them, and regressions usually ship because nobody tested under those conditions.

VitalTest runs your real user flows under realistic constraints *before* a pull request merges, and shows you what changed.

## How it works

1. You describe a flow (open page → search → add to cart → checkout) in a small JSON file.
2. VitalTest runs it in headless Chromium (Playwright) under a **preset**: network speed, latency, jitter, packet loss, CPU slowdown, and memory cap.
3. It runs the flow **3 times and reports the median** (plus the spread), so CI noise doesn't produce false alarms.
4. It outputs raw, verifiable metrics: **LCP, TBT, scripted click-to-paint latency, JS heap peak, total transferred**, a HAR waterfall, and a **5-frame filmstrip** (1s, 3s, 5s, 7s, 9s).

No black-box 0–100 score. No predictions or models. Every number comes from a real browser run.

## Principles

- **Real measurements only.** No simulated or predicted load times.
- **Advisory, not blocking.** CI runners are noisy; v1 never blocks a merge by default.
- **Your code stays with you.** The GitHub Action runs inside your CI and reads only the PR's `git diff` locally. AI hints are optional (bring your own key) and can be turned off entirely with `--no-ai`.
- **Honest about limits.** See below.

## Roadmap

| Phase | What | Status |
|---|---|---|
| 1 | Standalone runner CLI: presets, multi-step flows, 3-pass median, HAR, filmstrip | In progress |
| 2 | GitHub Action posting a single, updating PR comment with diff vs `main` | Planned |
| 3 | Thin API: stored baselines and API keys | Planned |
| 4 | Optional AI root-cause hints anchored to the PR diff | Planned |
| 5 | Billing, landing page, trend dashboard | Planned |

## Quick start (development)

Requirements: Node LTS (24), pnpm. Linux is required to verify kernel-level network shaping.

```bash
pnpm install
pnpm typecheck
pnpm test

# inspect a preset
pnpm --filter @vitaltest/presets run show-preset tier3-patchy-4g
```

Runner usage (arrives in Phase 1.2):

```bash
vitaltest run --flow flows/checkout.json --preset tier3-patchy-4g --passes 3 --out ./out
```

## Presets

| Preset | Intent |
|---|---|
| `tier2-jio-peak` | Typical Tier-2 city 4G during peak hours |
| `tier3-patchy-4g` | Higher latency, jitter, and loss |
| `budget-android-floor` | Slow network plus a heavily slowed CPU and 2 GB RAM |

> **Current preset values are placeholders** (`provenance.verified: false`). They will be replaced with numbers derived from public TRAI MySpeed and Google CrUX data, and the source will be recorded in each preset.

## Limitations (read these)

- Linux container throttling **does not** replicate Android OEM thermal throttling or exact Android out-of-memory tab kills.
- CPU slowdown is a **multiplier on the host CPU**, so results vary between machines. Each run records the environment and a CPU benchmark so this is visible.
- TBT and scripted click-to-paint are **lab proxies for INP**, not INP itself.
- Under 3% packet loss (`tier3-patchy-4g`) with `tc netem`, LCP varied from **6.48 s to 18.60 s** across 3 passes (`[9368, 18600, 6484]`, `cv = 0.450`) on a deterministic fixture (`out/docker-netem`). **Lossy presets are not suitable for median diffing.** Current loss values are unverified placeholder assumptions (the updated TRAI MySpeed app states it measures latency, jitter, and packet loss, while legacy `data.gov.in` CSV exports document throughput and signal strength only; actual published export schemas have not yet been verified).
- **CPU throttling is verified per pass and effective slowdown is reported** — VitalTest never claims to emulate a specific phone. In VirtualBox VM tests, CDP `Emulation.setCPUThrottlingRate({ rate: 4 })` landed in band in `10–16` of `20` trials (conditions `c1`–`c5`). On GitHub `ubuntu-latest` (two runs on different CPU models: `AMD EPYC 7763` and `9V45`), both `c1` and `c3` hit `20/20` in band (`3.93x–4.44x` for requested `4x`). As far as tested, the instability is VM-specific; the reference environment is a GitHub-hosted runner, and per-pass verification remains active as a safeguard. **Not yet tested on the GitHub-hosted runner:** Docker `--cpus` limits, `tc netem`, and concurrent-load conditions. Chromium's `longtask` durations (and therefore TBT) are also noisy under throttling for single short tasks.
- The shaping probe's `achievedDownloadKbps` reads low on short transfers at high RTT due to TCP slow start (for example, on the ~3 MB probe at 250 ms RTT with a 50 Mbps cap, `calibration-latency-only` achieved ~10 Mbps).
- Kernel-level shaping (`tc netem`) needs Linux and `NET_ADMIN`. When unavailable, VitalTest falls back to browser-level emulation (no jitter or packet loss) and **labels the fallback** in the results.
- GitHub-hosted runners are in the US and add latency to Indian sites. Accurate results for Indian origins will eventually require an India-region runner.
- The manual flake study workflow (`.github/workflows/flake-study.yml`, default 20 rounds x 6 conditions) is **long-running** (timeout 330 min); check your GitHub Actions free minutes / billing plan before dispatching it.

## Data sources

Network presets use only commercially permissible public data: TRAI MySpeed (GODL) and Google CrUX. Datasets with non-commercial licenses are not used.

## Project layout

```text
packages/presets   # versioned network + device presets (Zod-validated)
packages/runner    # Playwright harness, shaping, metrics, filmstrip
fixtures/site      # small deterministic site used to test the runner
docker/            # pinned runner image
```

See [`CONTEXT.md`](./CONTEXT.md) for full scope, conventions, and rules for contributors and coding agents.

## License

TBD.
