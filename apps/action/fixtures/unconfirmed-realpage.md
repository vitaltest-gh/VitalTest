<!-- vitaltest-pr-report -->

## VitalTest: A +33.0% LCP difference was seen, but could not be told apart from this page's run-to-run variation.

**Run:** preset `c1-rate-latency` · 2026-12-26 16:36:59 UTC

Advisory only — extra confirmation passes were run and the distributions still overlapped.

| Metric | Base median | Head median | Δ abs | Δ % | Verdict | Flags at | p-value | Base min–max | Head min–max |
|---|---:|---:|---:|---:|---|---|---:|---|---|
| LCP | 1472.0 ms | 1958.0 ms | +486.0 ms | +33.0% | Not distinguishable from noise | >10% and >50 ms | 0.3939 | 1336.0–2108.0 ms | 1324.0–2116.0 ms |
| FCP | 1204.0 ms | 1190.0 ms | -14.0 ms | -1.2% | No significant change | >10% and >50 ms | n/a | 1148.0–1272.0 ms | 1116.0–1272.0 ms |
| TBT (lab) | 37.0 ms | 30.0 ms | -7.0 ms | -18.9% | No significant change | >10% and >50 ms | n/a | 18.0–72.0 ms | 18.0–49.0 ms |
| Transferred bytes | 2226.9 KB | 2220.6 KB | -6.3 KB | -0.3% | No significant change | >5% and >5 KB | n/a | 2226.7–2230.3 KB | 2214.1–2226.8 KB |

**Environment:** shaping=`netem` · CPU slowdown: requested `4x`, effective median base `4.23x`, head `4.28x` · invalid passes replaced: `0` (base 0, head 0) · CPU: `AMD EPYC 7763 64-Core Processor` · preset: `c1-rate-latency`.

<details>
<summary>Informational metrics &amp; LCP diagnostics</summary>

| Metric | Key | Base median | Head median | Δ abs | Δ % | Base min–max | Head min–max |
|---|---|---:|---:|---:|---:|---|---|
| Long task count | `longTaskCount` | 3 count | 2 count | -1 | -33.3% | 2–4 | 2–2 |
| Long task total | `longTaskTotalMs` | 184.5 ms | 130.0 ms | -54.5 ms | -29.5% | 138.0–272.0 ms | 118.0–149.0 ms |
| JS heap peak | `jsHeapPeakMb` | 4.8 MB | 4.8 MB | -0.0 MB | -0.1% | 3.9–4.8 MB | 4.7–4.8 MB |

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
<summary>Warnings (2)</summary>

- Preset "c1-rate-latency" uses unverified placeholder values (provenance.verified=false).
- Shaping probe RTT (325.2 ms) differs from preset rttMs (150 ms) by 175.2 ms (116.8%, > max(25%, 10 ms) = 37.5 ms tolerance).

</details>

---
**Assumptions & limits:** preset `c1-rate-latency` (origin: `custom`) · limits: `2048 MB` RAM, `2` CPUs · target: `4087 kbps` down, `150 ms` RTT.
The network numbers in this preset are assumptions or placeholders, not values measured from public data.
Does **not** emulate real Android device thermal throttling or OEM memory killers; CPU slowdown is a multiplier on the runner CPU, so CPU-bound timings vary with host speed. TBT (lab) and scripted click-to-paint are lab proxies for INP, not INP itself.
