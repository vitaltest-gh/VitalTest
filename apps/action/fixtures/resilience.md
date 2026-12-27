<!-- vitaltest-pr-report -->

## VitalTest: Resilience profile (no verdicts)

**Run:** preset `c5-loss-3` · 2026-12-26 08:41:04 UTC

This preset is a **resilience profile** (>1% packet loss): run-to-run variation is too high for reliable median diffing, so no regression verdicts are emitted. Inspect min, median, and max per side below.

| Metric | Base min / med / max | Head min / med / max | Status |
|---|---|---|---|
| LCP | 2920.0 / 2936.0 / 2956.0 ms | 2916.0 / 2916.0 / 2940.0 ms | No verdict (resilience) |
| FCP | 376.0 / 408.0 / 432.0 ms | 368.0 / 376.0 / 424.0 ms | No verdict (resilience) |
| TBT (lab) | 1182.0 / 1182.0 / 1436.0 ms | 1147.0 / 1182.0 / 1325.0 ms | No verdict (resilience) |
| Transferred bytes | 1033.5 / 1033.5 / 1033.5 KB | 1033.5 / 1033.5 / 1033.5 KB | No verdict (resilience) |
| Click to paint (add-to-cart) | 23.5 / 23.7 / 25.8 ms | 14.4 / 24.6 / 26.3 ms | No verdict (resilience) |
| Click to paint (search) | 320.5 / 326.3 / 329.5 ms | 321.1 / 327.9 / 337.9 ms | No verdict (resilience) |

**Environment:** shaping=`netem` · CPU slowdown: requested `4x`, effective median base `4.19x`, head `4.26x` · invalid passes replaced: `0` (base 0, head 0) · CPU: `Intel(R) Xeon(R) Platinum 8573C` · preset: `c5-loss-3`.

<details>
<summary>Informational metrics &amp; LCP diagnostics</summary>

| Metric | Key | Base median | Head median | Δ abs | Δ % | Base min–max | Head min–max |
|---|---|---:|---:|---:|---:|---|---|
| JS heap peak | `jsHeapPeakMb` | 2.3 MB | 2.3 MB | +0.0 MB | +0.3% | 2.2–2.3 MB | 2.2–2.3 MB |

</details>

<details>
<summary>How to read this</summary>

- **Advisory only:** this report does not block merging in v1.
- **Design:** 3 counted pass(es) per side (base/head), measured in alternating ABBA order inside the same job.
- **Confirm round:** No (round 1 only; no metric crossed its flag rule).
- **Separation threshold (alpha):** `not recorded (legacy run)` (Mann-Whitney U test on combined passes after confirm round).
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
<summary>Warnings (1)</summary>

- Preset "c1-rate-latency" uses unverified placeholder values (provenance.verified=false).

</details>

---
**Assumptions & limits:** preset `c5-loss-3` (origin: `custom`) · limits: `2048 MB` RAM, `2` CPUs · target: `4087 kbps` down, `150 ms` RTT.
The network numbers in this preset are assumptions or placeholders, not values measured from public data.
Does **not** emulate real Android device thermal throttling or OEM memory killers; CPU slowdown is a multiplier on the runner CPU, so CPU-bound timings vary with host speed. TBT (lab) and scripted click-to-paint are lab proxies for INP, not INP itself.
