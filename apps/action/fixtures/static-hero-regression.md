<!-- vitaltest-pr-report -->

## VitalTest: Possible regression: Transferred bytes +251.4 KB (+310.8%), LCP +576.0 ms (+52.1%)

**Run:** base static build of [`38af117`](https://github.com/org/demo/commit/38af117000000000000000000000000000000000) · head static build of [`abcdef0`](https://github.com/org/demo/commit/abcdef0000000000000000000000000000000000) · flow `page load` · preset `c1-rate-latency` · [workflow run](https://github.com/org/demo/actions/runs/12345) · 2026-12-26 19:16:49 UTC

Advisory only — this report does not block merging.

| Metric | Base median | Head median | Δ abs | Δ % | Verdict | Flags at | p-value | Base min–max | Head min–max |
|---|---:|---:|---:|---:|---|---|---:|---|---|
| LCP | 1106.0 ms | 1682.0 ms | +576.0 ms | +52.1% | Possible regression | >10% and >50 ms | 0.0022 | 1052.0–1140.0 ms | 1624.0–1720.0 ms |
| FCP | 580.0 ms | 584.0 ms | +4.0 ms | +0.7% | No significant change | >10% and >50 ms | 0.9697 | 572.0–612.0 ms | 536.0–636.0 ms |
| TBT (lab) | 0.0 ms | 0.0 ms | +0.0 ms | +0.0% | No significant change | >10% and >50 ms | 1.0000 | 0.0–0.0 ms | 0.0–0.0 ms |
| Transferred bytes | 80.9 KB | 332.3 KB | +251.4 KB | +310.8% | Possible regression | >5% and >5 KB | 0.0022 | 80.9–80.9 KB | 332.3–332.3 KB |

### Where the LCP change comes from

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
