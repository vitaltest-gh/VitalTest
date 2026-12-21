#!/usr/bin/env bash
set -euo pipefail

# Runs VitalTest inside Docker with preset-derived --memory and --cpus limits.
# Always uses --init and --ipc=host for Chromium stability.
#
# Usage:
#   ./scripts/run-in-docker.sh --preset tier3-patchy-4g [options]
#
# Options:
#   --preset <name>       Preset name from @vitaltest/presets (mutually exclusive with --preset-file)
#   --preset-file <path>  Custom preset JSON path (absolute or relative to repo root)
#   --flow <path>         Flow JSON path relative to repo root (default: fixtures/flows/basic-heavy.json)
#   --url <url>           URL to test instead of --flow
#   --shaping <mode>      auto | netem | cdp | none (default: auto)
#   --passes <n>          Measured passes (default: 3)
#   --warmup <n>          Discarded warmup passes (default: 1)
#   --out <dir>           Output dir relative to repo root (default: out/docker)
#   --network <name>      Docker network to join (e.g. docker_vitaltest for compose fixture)
#   --rewrite-fixture     Rewrite http://localhost:4173 -> http://fixture:4173 in a temp copy of --flow
#   --no-net-admin        Omit --cap-add=NET_ADMIN (for testing --shaping auto fallback to cdp)
#   --image <tag>         Docker image tag (default: vitaltest-runner:1.65.2)

PRESET=""
PRESET_FILE=""
FLOW="fixtures/flows/basic-heavy.json"
URL=""
SHAPING="auto"
PASSES="3"
WARMUP="1"
OUT_DIR="out/docker"
NETWORK=""
REWRITE_FIXTURE="0"
NET_ADMIN="1"
IMAGE="vitaltest-runner:1.65.2"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --preset) PRESET="$2"; shift 2 ;;
    --preset-file) PRESET_FILE="$2"; shift 2 ;;
    --flow) FLOW="$2"; shift 2 ;;
    --url) URL="$2"; shift 2 ;;
    --shaping) SHAPING="$2"; shift 2 ;;
    --passes) PASSES="$2"; shift 2 ;;
    --warmup) WARMUP="$2"; shift 2 ;;
    --out) OUT_DIR="$2"; shift 2 ;;
    --network) NETWORK="$2"; shift 2 ;;
    --rewrite-fixture) REWRITE_FIXTURE="1"; shift ;;
    --no-net-admin) NET_ADMIN="0"; shift ;;
    --image) IMAGE="$2"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

if [[ -n "$PRESET" && -n "$PRESET_FILE" ]]; then
  echo "Error: --preset and --preset-file are mutually exclusive." >&2
  exit 1
fi
if [[ -z "$PRESET" && -z "$PRESET_FILE" ]]; then
  echo "Error: provide either --preset <name> or --preset-file <path>." >&2
  exit 1
fi

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$REPO_ROOT/$OUT_DIR"

PRESET_FILE_ABS=""
PRESET_CONTAINER_PATH=""
if [[ -n "$PRESET_FILE" ]]; then
  if [[ "$PRESET_FILE" == /* ]]; then
    PRESET_FILE_ABS="$PRESET_FILE"
  else
    PRESET_FILE_ABS="$REPO_ROOT/$PRESET_FILE"
  fi
  if [[ ! -f "$PRESET_FILE_ABS" ]]; then
    echo "Error: preset file not found: $PRESET_FILE_ABS" >&2
    exit 1
  fi
  PRESET_BASENAME="$(basename "$PRESET_FILE_ABS")"
  PRESET_CONTAINER_PATH="/tmp/vitaltest-preset/$PRESET_BASENAME"
  # Validate with PresetSchema and read device.memoryMb/cpus inside the image (no host Node required).
  PRESET_LIMITS="$(docker run --rm --entrypoint sh -v "$PRESET_FILE_ABS:$PRESET_CONTAINER_PATH:ro" "$IMAGE" -c \
    'node --import /app/packages/runner/node_modules/tsx/dist/loader.mjs -e "import { readFileSync } from \"node:fs\"; import { PresetSchema } from \"/app/packages/presets/src/index.ts\"; const p = PresetSchema.parse(JSON.parse(readFileSync(process.argv[1], \"utf8\"))); console.log(p.device.memoryMb + \" \" + p.device.cpus);" "$1"' \
    _ "$PRESET_CONTAINER_PATH")"
else
  # Read device.memoryMb and device.cpus through @vitaltest/presets inside the image (no host Node required).
  PRESET_LIMITS="$(docker run --rm --entrypoint sh "$IMAGE" -c \
    'JSON="$(/app/packages/presets/node_modules/.bin/tsx /app/packages/presets/src/cli.ts show "$1")" && node -e "const p = JSON.parse(process.argv[1]); console.log(p.device.memoryMb + \" \" + p.device.cpus);" "$JSON"' \
    _ "$PRESET")"
fi

MEMORY_MB="${PRESET_LIMITS%% *}"
CPUS="${PRESET_LIMITS##* }"

if [[ -z "$MEMORY_MB" || -z "$CPUS" ]]; then
  echo "Error: failed to load memoryMb/cpus from preset '${PRESET:-$PRESET_FILE}'." >&2
  exit 1
fi

DOCKER_ARGS=(
  run --rm --init --ipc=host
  --memory "${MEMORY_MB}m"
  --cpus "$CPUS"
  -v "$REPO_ROOT/$OUT_DIR:/app/out"
)

if [[ "$NET_ADMIN" == "1" ]]; then
  DOCKER_ARGS+=(--cap-add=NET_ADMIN)
fi

if [[ -n "$NETWORK" ]]; then
  DOCKER_ARGS+=(--network "$NETWORK")
fi

TMP_FLOW=""
cleanup_tmp() {
  if [[ -n "$TMP_FLOW" && -f "$TMP_FLOW" ]]; then
    rm -f "$TMP_FLOW"
  fi
}
trap cleanup_tmp EXIT

RUNNER_ARGS=(
  run
  --passes "$PASSES"
  --warmup "$WARMUP"
  --shaping "$SHAPING"
  --out "/app/out"
)

if [[ -n "$PRESET_FILE_ABS" ]]; then
  DOCKER_ARGS+=(-v "$PRESET_FILE_ABS:$PRESET_CONTAINER_PATH:ro")
  RUNNER_ARGS+=(--preset-file "$PRESET_CONTAINER_PATH")
else
  RUNNER_ARGS+=(--preset "$PRESET")
fi

if [[ -n "$URL" ]]; then
  RUNNER_ARGS+=(--url "$URL")
else
  FLOW_ABS="$REPO_ROOT/$FLOW"
  if [[ ! -f "$FLOW_ABS" ]]; then
    echo "Error: flow file not found: $FLOW_ABS" >&2
    exit 1
  fi
  if [[ "$REWRITE_FIXTURE" == "1" ]]; then
    TMP_FLOW="$(mktemp)"
    sed 's|http://localhost:4173|http://fixture:4173|g' "$FLOW_ABS" > "$TMP_FLOW"
    DOCKER_ARGS+=(-v "$TMP_FLOW:/tmp/vitaltest-flow.json:ro")
    RUNNER_ARGS+=(--flow "/tmp/vitaltest-flow.json")
  else
    DOCKER_ARGS+=(-v "$FLOW_ABS:/tmp/vitaltest-flow.json:ro")
    RUNNER_ARGS+=(--flow "/tmp/vitaltest-flow.json")
  fi
fi

echo "Running VitalTest container: preset=${PRESET:-$PRESET_FILE} memory=${MEMORY_MB}m cpus=$CPUS net_admin=$NET_ADMIN shaping=$SHAPING"
docker "${DOCKER_ARGS[@]}" "$IMAGE" "${RUNNER_ARGS[@]}"
