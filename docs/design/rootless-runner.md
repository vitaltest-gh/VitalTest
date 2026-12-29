# Design: Rootless Browser Runner via Shared-Netns Helper Container

**Status:** Design note (prototype tested on VM scratch only; not yet adopted in `v0.2.3`).

## Motivation

Today (`v0.2.3`), `vitaltest-runner` drops all Linux capabilities except `NET_ADMIN` (`--cap-drop ALL --cap-add NET_ADMIN --security-opt no-new-privileges`), pins both base image stages by `@sha256:` digest, and runs as `UID 0` (`root`) so `tc netem` and `ifb0` setup can execute in the same container before Chromium launches.

Separating network shaping privileges from the Chromium process shrinks the blast radius if a malicious web page escapes Chromium's renderer.

## Architecture

1. **Shaper helper container (`vitaltest-shaper-<runId>`):**
   - Runs a minimal `iproute2`-only entrypoint (no browser, no target HTML/JS execution).
   - Attached to the isolated bridge network (`--network vitaltest-<runId>`).
   - Capabilities: `--cap-drop ALL --cap-add NET_ADMIN --security-opt no-new-privileges`.
   - Applies `tc qdisc` / `ifb0` / `netem` rules on `eth0` in its network namespace, then sleeps until signalled (running teardown on `SIGTERM`).
2. **Browser runner container (`vitaltest-runner-<runId>`):**
   - Joins the shaper's network namespace via `--network container:vitaltest-shaper-<runId>`.
   - Runs as a non-root user (`--user 1000:1000`, e.g. Playwright's `pwuser`).
   - Capabilities: **`--cap-drop ALL`** (zero `NET_ADMIN`, zero `CAP_SYS_ADMIN`, `--security-opt no-new-privileges`).
   - Output directory mounted owned by `1000:1000` (no `chmod 0777` needed).
   - Executes `vitaltest compare --shaping none` (or a new `--shaping external` mode that keeps CPU throttling + verification active while assuming kernel shaping was applied by the helper).

## Key invariants to verify before adopting

1. Traffic originating from the non-root browser container leaves through the shared `eth0` shaped by `vitaltest-shaper-<runId>` (verify with `tc -s qdisc show` and RTT/throughput probe).
2. Chromium launches cleanly as non-root with `--cap-drop ALL` and `--security-opt no-new-privileges` (check `--no-sandbox` requirement vs user-namespace sandbox / seccomp profile on `ubuntu-latest`).
3. Orchestrator cleanup removes browser container first, signals helper for `tc` teardown, removes helper container, then removes bridge network.
4. No significant latency/startup regression compared to the single-container model.

## Migration path

1. Add a `--shaping external` CLI mode (keeps CDP CPU throttling + verification active, runs RTT/throughput probe, does not invoke `tc`).
2. Add a minimal Alpine/Debian `iproute2` shaper image or reuse the pinned runner image with an `iproute2`-only entrypoint.
3. Update `run-action.ts` to launch shaper first, wait for ready file/signal, launch non-root runner with `--network container:<shaper>`, and tear down in reverse order.
