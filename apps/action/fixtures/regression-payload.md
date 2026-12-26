<!-- vitaltest-pr-report -->

## VitalTest: Possible regression: Transferred bytes +200.4 KB (+19.4%), LCP +426.0 ms (+14.6%)

**Run:** preset `c1-rate-latency` · 2026-12-26 08:42:07 UTC

Advisory only — this report does not block merging.

| Metric | Base median | Head median | Δ abs | Δ % | Verdict | Flags at | p-value | Base min–max | Head min–max |
|---|---:|---:|---:|---:|---|---|---:|---|---|
| LCP | 2912.0 ms | 3338.0 ms | +426.0 ms | +14.6% | Possible regression | >10% and >50 ms | 0.0022 | 2912.0–2916.0 ms | 3336.0–3348.0 ms |
| FCP | 364.0 ms | 364.0 ms | +0.0 ms | +0.0% | No significant change | >10% and >50 ms | n/a | 356.0–368.0 ms | 360.0–376.0 ms |
| TBT (lab) | 768.5 ms | 780.5 ms | +12.0 ms | +1.6% | No significant change | >10% and >50 ms | n/a | 753.0–931.0 ms | 760.0–787.0 ms |
| Transferred bytes | 1033.5 KB | 1233.9 KB | +200.4 KB | +19.4% | Possible regression | >5% and >5 KB | 0.0022 | 1033.5–1033.5 KB | 1233.9–1233.9 KB |
| Click to paint (add-to-cart) | 27.4 ms | 26.1 ms | -1.2 ms | -4.4% | No significant change | >20% and >10 ms | n/a | 25.7–28.0 ms | 22.9–27.7 ms |
| Click to paint (search) | 322.8 ms | 323.5 ms | +0.7 ms | +0.2% | No significant change | >20% and >10 ms | n/a | 322.0–327.3 ms | 322.9–331.2 ms |

**Environment:** shaping=`netem` · CPU slowdown: requested `4x`, effective median base `4.14x`, head `4.21x` · invalid passes replaced: `1` (base 1, head 0) · CPU: `Intel(R) Xeon(R) 6973P-C` · preset: `c1-rate-latency`.

<details>
<summary>Informational metrics &amp; LCP diagnostics</summary>

| Metric | Key | Base median | Head median | Δ abs | Δ % | Base min–max | Head min–max |
|---|---|---:|---:|---:|---:|---|---|
| JS heap peak | `jsHeapPeakMb` | 2.5 MB | 2.3 MB | -0.2 MB | -7.4% | 2.3–2.7 MB | 2.2–2.5 MB |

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
- Click to paint (add-to-cart) (`clickToPaintMs.add-to-cart`): relative > `20%` and absolute > `10 ms`
- Click to paint (search) (`clickToPaintMs.search`): relative > `20%` and absolute > `10 ms`

**LCP breakdown definitions (informational only):**
- **TTFB:** `navigation.responseStart`.
- **Resource load delay:** `max(0, resource.startTime - TTFB)` (discovery/parse delay; note `web-vitals` `onLCP` folds queueing into `resourceLoadDelay` when `Timing-Allow-Origin` exposes `requestStart`).
- **Request queue:** `max(0, effectiveRequestStart - resource.startTime)` where `effectiveRequestStart = requestStart || startTime` (connection/stream queueing; `0` when `requestStart` is unavailable).
- **Resource load duration:** `max(0, resource.responseEnd - effectiveRequestStart)` (matches `web-vitals` `onLCP` fallback when `requestStart` is `0`).
- **Element render delay:** `max(0, LCP - resource.responseEnd)` (or `LCP - TTFB` for text LCP).
- HAR timings are **not** guaranteed to agree with these parts: Playwright's HAR omits `timings.blocked` and folds pre-`requestStart` queueing into `timings.receive`.

</details>

<details>
<summary>Warnings (3)</summary>

- Replaced invalid passes due to CPU throttle verification/crash (base retries=1, head retries=0).
- Preset "c1-rate-latency" uses unverified placeholder values (provenance.verified=false).
- base attempt 1 (initial): INVALID PASS (base slot 1, excluded): Pre-flow effective CPU slowdown 10.02x outside [2.8x, 5.6x] for requested 4x.

</details>

---
**Assumptions & limits:** preset `c1-rate-latency` (origin: `custom`) · limits: `2048 MB` RAM, `2` CPUs · target: `4087 kbps` down, `150 ms` RTT.
The network numbers in this preset are assumptions or placeholders, not values measured from public data.
Does **not** emulate real Android device thermal throttling or OEM memory killers; CPU slowdown is a multiplier on the runner CPU, so CPU-bound timings vary with host speed. TBT (lab) and scripted click-to-paint are lab proxies for INP, not INP itself.
