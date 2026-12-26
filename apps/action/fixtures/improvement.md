<!-- vitaltest-pr-report -->

## VitalTest: Improvement detected: LCP -372.0 ms (-11.3%)

**Run:** preset `c4-loss-1` · 2026-12-26 09:16:56 UTC

Advisory only — measured in the same job in alternating ABBA order.

| Metric | Base median | Head median | Δ abs | Δ % | Verdict | Flags at | p-value | Base min–max | Head min–max |
|---|---:|---:|---:|---:|---|---|---:|---|---|
| LCP | 3308.0 ms | 2936.0 ms | -372.0 ms | -11.3% | Possible improvement | >10% and >50 ms (confirm) | n/a | 2924.0–8252.0 ms | 2924.0–3772.0 ms |
| FCP | 418.0 ms | 374.0 ms | -44.0 ms | -10.5% | No significant change | >10% and >50 ms (confirm) | n/a | 372.0–880.0 ms | 372.0–436.0 ms |
| TBT (lab) | 1163.5 ms | 1171.0 ms | +7.5 ms | +0.6% | No significant change | >10% and >50 ms | n/a | 1132.0–1192.0 ms | 1142.0–1191.0 ms |
| Transferred bytes | 1033.5 KB | 1033.5 KB | +0.0 KB | +0.0% | No significant change | >5% and >5 KB | n/a | 1033.5–1033.5 KB | 1033.5–1033.5 KB |
| Click to paint (add-to-cart) | 23.5 ms | 24.3 ms | +0.8 ms | +3.4% | No significant change | >20% and >10 ms | n/a | 22.5–25.2 ms | 22.7–25.5 ms |
| Click to paint (search) | 321.2 ms | 322.4 ms | +1.3 ms | +0.4% | No significant change | >20% and >10 ms | n/a | 320.3–332.6 ms | 321.0–328.4 ms |

**Environment:** shaping=`netem` · CPU slowdown: requested `4x`, effective median base `4.22x`, head `4.21x` · invalid passes replaced: `0` (base 0, head 0) · CPU: `Intel(R) Xeon(R) Platinum 8573C` · preset: `c4-loss-1`.

<details>
<summary>Informational metrics &amp; LCP diagnostics</summary>

| Metric | Key | Base median | Head median | Δ abs | Δ % | Base min–max | Head min–max |
|---|---|---:|---:|---:|---:|---|---|
| JS heap peak | `jsHeapPeakMb` | 2.3 MB | 2.3 MB | +0.0 MB | +0.1% | 2.2–2.5 MB | 2.2–2.6 MB |

</details>

<details>
<summary>How to read this</summary>

- **Advisory only:** this report does not block merging in v1.
- **Design:** 6 counted pass(es) per side (base/head), measured in alternating ABBA order inside the same job.
- **Confirm round:** Yes (+3 extra alternating pairs were run after round 1).
- **Separation threshold (alpha):** `not recorded (legacy run)` (Mann-Whitney U test on combined passes after confirm round).
- **Low-loss boundary:** `1%` packet loss (above this is resilience-only, no verdicts).

**Rule parameters from `compare.json`:**
- LCP (`lcpMs`): relative > `10%` and absolute > `50 ms` (confirm required under low loss)
- FCP (`fcpMs`): relative > `10%` and absolute > `50 ms` (confirm required under low loss)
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
<summary>Warnings (2)</summary>

- Low-loss preset (packetLossPct=1%): loss adds variance; rely on confirm-on-flag.
- Preset "c4-loss-1" uses unverified placeholder values (provenance.verified=false).

</details>

---
**Assumptions & limits:** preset `c4-loss-1` (origin: `custom`) · limits: `2048 MB` RAM, `2` CPUs · target: `4087 kbps` down, `150 ms` RTT.
The network numbers in this preset are assumptions or placeholders, not values measured from public data.
Does **not** emulate real Android device thermal throttling or OEM memory killers; CPU slowdown is a multiplier on the runner CPU, so CPU-bound timings vary with host speed. TBT (lab) and scripted click-to-paint are lab proxies for INP, not INP itself.
