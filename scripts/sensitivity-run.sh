#!/usr/bin/env bash
set -euo pipefail

# Step 1.4b sensitivity (detection) study driver.
# Interleaves (condition, variant) pairs in rounds so runner drift affects all
# pairs equally. Failures are DATA: exit codes recorded, never retried or dropped.
#
# Usage:
#   ./scripts/sensitivity-run.sh [options]
#
# Options:
#   --runs <R>              Number of interleaved rounds (default: 10)
#   --conditions <list>     Comma-separated preset names (default: c1-rate-latency,c4-loss-1)
#   --variants <list>       Comma-separated variants (default: base,payload,task,click)
#   --passes <n>            Passes per run (default: 3)
#   --warmup <n>            Warmup passes per run (default: 1)
#   --out <dir>             Output root relative to repo root (default: out/sensitivity)
#   --network <name>        Docker network (default: docker_vitaltest)
#   --image <tag>           Docker image tag (default: vitaltest-runner:1.65.2)

RUNS="10"
CONDITIONS_RAW="c1-rate-latency,c4-loss-1"
VARIANTS_RAW="base,payload,task,click"
PASSES="3"
WARMUP="1"
OUT_DIR="out/sensitivity"
NETWORK="docker_vitaltest"
IMAGE="vitaltest-runner:1.65.2"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --runs) RUNS="$2"; shift 2 ;;
    --conditions) CONDITIONS_RAW="$2"; shift 2 ;;
    --variants) VARIANTS_RAW="$2"; shift 2 ;;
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
IFS=',' read -r -a VARIANTS <<< "$VARIANTS_RAW"

mkdir -p "$REPO_ROOT/$OUT_DIR"
LOG_TSV="$REPO_ROOT/$OUT_DIR/run-log.tsv"
printf "round\tcondition\tvariant\trun\texit_code\tduration_s\tstarted_at\n" > "$LOG_TSV"

echo "Sensitivity study starting: runs=$RUNS conditions=${CONDITIONS[*]} variants=${VARIANTS[*]} out=$OUT_DIR"

for ((round = 1; round <= RUNS; round += 1)); do
  ROUND_START_EPOCH="$(date +%s)"
  RUN_TAG="$(printf "run-%02d" "$round")"
  echo "=== [$(date -u +"%Y-%m-%dT%H:%M:%SZ")] Round $round/$RUNS ($RUN_TAG) ==="

  for cond in "${CONDITIONS[@]}"; do
    PRESET_FILE="fixtures/presets/flake/$cond.json"
    if [[ ! -f "$REPO_ROOT/$PRESET_FILE" ]]; then
      echo "Error: preset file not found: $REPO_ROOT/$PRESET_FILE" >&2
      exit 1
    fi

    for variant in "${VARIANTS[@]}"; do
      if [[ "$variant" == "base" ]]; then
        FLOW="fixtures/flows/basic-heavy-work.json"
      else
        FLOW="fixtures/flows/sensitivity-$variant.json"
      fi

      if [[ ! -f "$REPO_ROOT/$FLOW" ]]; then
        echo "Error: flow file not found for variant '$variant': $REPO_ROOT/$FLOW" >&2
        exit 1
      fi

      RUN_OUT="$OUT_DIR/$cond/$variant/$RUN_TAG"
      mkdir -p "$REPO_ROOT/$RUN_OUT"
      STARTED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
      T0="$(date +%s)"
      echo "[$STARTED_AT] Round $round/$RUNS cond=$cond variant=$variant -> $RUN_OUT"

      set +e
      "$REPO_ROOT/scripts/run-in-docker.sh" \
        --preset-file "$PRESET_FILE" \
        --flow "$FLOW" \
        --rewrite-fixture \
        --shaping netem \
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
      printf "%d\t%s\t%s\t%s\t%d\t%d\t%s\n" "$round" "$cond" "$variant" "$RUN_TAG" "$RC" "$DUR" "$STARTED_AT" >> "$LOG_TSV"
      echo "[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] Finished cond=$cond variant=$variant $RUN_TAG exit=$RC duration=${DUR}s"
    done
  done

  if [[ "$round" -eq 1 ]]; then
    ROUND1_END_EPOCH="$(date +%s)"
    ROUND1_SEC="$((ROUND1_END_EPOCH - ROUND_START_EPOCH))"
    EST_TOTAL_SEC="$((ROUND1_SEC * RUNS))"
    EST_TOTAL_MIN="$(( (EST_TOTAL_SEC + 59) / 60 ))"
    echo "=== Round 1 duration: ${ROUND1_SEC}s -> estimated total runtime for $RUNS round(s): ${EST_TOTAL_SEC}s (~${EST_TOTAL_MIN} min) ==="
  fi
done

echo "Sensitivity study finished at $(date -u +"%Y-%m-%dT%H:%M:%SZ"). Run log: $LOG_TSV"
