#!/usr/bin/env bash
set -euo pipefail

# Step 1.4 flakiness harness driver.
# Runs repeated full `vitaltest` executions via scripts/run-in-docker.sh,
# interleaving conditions in rounds so slow runner drift hits all conditions equally.
#
# Failed / insufficient-valid-passes runs are DATA: exit codes are recorded,
# runs are NEVER retried or dropped by this driver.
#
# Usage:
#   ./scripts/flake-run.sh [options]
#
# Options:
#   --runs <R>              Number of rounds/runs per condition (default: 20)
#   --conditions <list>     Comma-separated condition names
#                           (default: c0-none,c1-rate-latency,c2-jitter,c3-loss-0-5,c4-loss-1,c5-loss-3)
#   --flow <path>           Flow JSON relative to repo root (default: fixtures/flows/basic-heavy-work.json)
#   --passes <n>            Passes per run (default: 3)
#   --warmup <n>            Warmup passes per run (default: 1)
#   --out <dir>             Base output dir relative to repo root (default: out/flake)
#   --network <name>        Docker network (default: docker_vitaltest)
#   --image <tag>           Docker image tag (default: vitaltest-runner:1.65.2)

RUNS="20"
CONDITIONS_RAW="c0-none,c1-rate-latency,c2-jitter,c3-loss-0-5,c4-loss-1,c5-loss-3"
FLOW="fixtures/flows/basic-heavy-work.json"
PASSES="3"
WARMUP="1"
OUT_DIR="out/flake"
NETWORK="docker_vitaltest"
IMAGE="vitaltest-runner:1.65.2"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --runs) RUNS="$2"; shift 2 ;;
    --conditions) CONDITIONS_RAW="$2"; shift 2 ;;
    --flow) FLOW="$2"; shift 2 ;;
    --passes) PASSES="$2"; shift 2 ;;
    --warmup) WARMUP="$2"; shift 2 ;;
    --out) OUT_DIR="$2"; shift 2 ;;
    --network) NETWORK="$2"; shift 2 ;;
    --image) IMAGE="$2"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
IFS=',' read -r -a CONDITIONS <<< "$CONDITIONS_RAW"

mkdir -p "$REPO_ROOT/$OUT_DIR"
LOG_TSV="$REPO_ROOT/$OUT_DIR/run-log.tsv"
printf "round\tcondition\trun\texit_code\tduration_s\tstarted_at\n" > "$LOG_TSV"

echo "Flake study starting: runs=$RUNS conditions=${CONDITIONS[*]} flow=$FLOW passes=$PASSES warmup=$WARMUP out=$OUT_DIR"

for ((round = 1; round <= RUNS; round += 1)); do
  ROUND_START_EPOCH="$(date +%s)"
  RUN_TAG="$(printf "run-%02d" "$round")"
  echo "=== [$(date -u +"%Y-%m-%dT%H:%M:%SZ")] Round $round/$RUNS ($RUN_TAG) ==="

  for cond in "${CONDITIONS[@]}"; do
    RUN_OUT="$OUT_DIR/$cond/$RUN_TAG"
    mkdir -p "$REPO_ROOT/$RUN_OUT"

    if [[ "$cond" == "c0-none" ]]; then
      PRESET_FILE="fixtures/presets/flake/c1-rate-latency.json"
      SHAPING="none"
    else
      PRESET_FILE="fixtures/presets/flake/$cond.json"
      SHAPING="netem"
    fi

    if [[ ! -f "$REPO_ROOT/$PRESET_FILE" ]]; then
      echo "Error: preset file not found for condition '$cond': $REPO_ROOT/$PRESET_FILE" >&2
      exit 1
    fi

    STARTED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
    T0="$(date +%s)"
    echo "[$STARTED_AT] Round $round/$RUNS condition=$cond shaping=$SHAPING -> $RUN_OUT"

    set +e
    "$REPO_ROOT/scripts/run-in-docker.sh" \
      --preset-file "$PRESET_FILE" \
      --flow "$FLOW" \
      --rewrite-fixture \
      --shaping "$SHAPING" \
      --passes "$PASSES" \
      --warmup "$WARMUP" \
      --network "$NETWORK" \
      --image "$IMAGE" \
      --out "$RUN_OUT" > "$REPO_ROOT/$RUN_OUT/runner.log" 2>&1
    RC=$?
    set -e

    T1="$(date +%s)"
    DUR="$((T1 - T0))"
    echo "$RC" > "$REPO_ROOT/$RUN_OUT/exit-code.txt"
    printf "%d\t%s\t%s\t%d\t%d\t%s\n" "$round" "$cond" "$RUN_TAG" "$RC" "$DUR" "$STARTED_AT" >> "$LOG_TSV"
    echo "[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] Finished condition=$cond $RUN_TAG exit=$RC duration=${DUR}s"
  done

  if [[ "$round" -eq 1 ]]; then
    ROUND1_END_EPOCH="$(date +%s)"
    ROUND1_SEC="$((ROUND1_END_EPOCH - ROUND_START_EPOCH))"
    EST_TOTAL_SEC="$((ROUND1_SEC * RUNS))"
    EST_TOTAL_MIN="$(( (EST_TOTAL_SEC + 59) / 60 ))"
    echo "=== Round 1 duration: ${ROUND1_SEC}s -> estimated total runtime for $RUNS round(s): ${EST_TOTAL_SEC}s (~${EST_TOTAL_MIN} min) ==="
  fi
done

echo "Flake study finished at $(date -u +"%Y-%m-%dT%H:%M:%SZ"). Run log: $LOG_TSV"
