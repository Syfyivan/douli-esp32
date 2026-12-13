#!/usr/bin/env bash
set -euo pipefail

# Build Douli ESP32-S3 firmware (waveshare/esp32-s3-audio-board) on macOS/Linux.
# Usage:
#   . <esp-idf>/export.sh
#   ./scripts/build-firmware.sh [--silent-test] [--ws-url ws://...] [--ws-token ...]

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE_DIR="${DOULI_FIRMWARE_SOURCE_DIR:-$HOME/.cache/douli-firmware/xiaozhi}"
SOURCE_COMMIT="49b4380b3faa0ceadd28a3e78aaf0f311c46c57e"
PATCH_PATH="$REPO_ROOT/firmware/douli-persistent-connection.patch"
ARTIFACT_DIR="$REPO_ROOT/.runtime/firmware-repair"

SILENT_TEST=0
WS_URL=""
WS_TOKEN=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --silent-test) SILENT_TEST=1; shift ;;
    --ws-url) WS_URL="$2"; shift 2 ;;
    --ws-token) WS_TOKEN="$2"; shift 2 ;;
    --source-dir) SOURCE_DIR="$2"; shift 2 ;;
    -h|--help)
      echo "Usage: $0 [--silent-test] [--ws-url <url>] [--ws-token <token>] [--source-dir <dir>]"
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "${IDF_PATH:-}" ]]; then
  echo "Export the ESP-IDF 6.1 environment first (. <esp-idf>/export.sh)." >&2
  exit 1
fi

if [[ ! -d "$SOURCE_DIR" ]]; then
  mkdir -p "$(dirname "$SOURCE_DIR")"
  git clone --depth 1 --branch v2.5.2 https://github.com/78/xiaozhi-esp32.git "$SOURCE_DIR"
fi

ACTUAL_COMMIT="$(git -C "$SOURCE_DIR" rev-parse HEAD)"
if [[ "$ACTUAL_COMMIT" != "$SOURCE_COMMIT" ]]; then
  echo "Expected upstream commit $SOURCE_COMMIT; found $ACTUAL_COMMIT." >&2
  exit 1
fi

if ! git -C "$SOURCE_DIR" apply --reverse --check "$PATCH_PATH" 2>/dev/null; then
  git -C "$SOURCE_DIR" apply --check "$PATCH_PATH"
  git -C "$SOURCE_DIR" apply "$PATCH_PATH"
fi

CONFIG_NAME="config.json"
TEMP_CONFIG=""
cleanup() {
  if [[ -n "$TEMP_CONFIG" && -f "$TEMP_CONFIG" ]]; then
    rm -f "$TEMP_CONFIG"
  fi
}
trap cleanup EXIT

if [[ "$SILENT_TEST" == "1" || -n "$WS_URL" || -n "$WS_TOKEN" ]]; then
  BOARD_DIR="$SOURCE_DIR/main/boards/waveshare/esp32-s3-audio-board"
  TEMP_CONFIG="$BOARD_DIR/config.local-override.json"
  CONFIG_NAME="config.local-override.json"
  python3 - "$BOARD_DIR/config.json" "$TEMP_CONFIG" "$SILENT_TEST" "$WS_URL" "$WS_TOKEN" <<'PY'
import json, sys
src, dst, silent, ws_url, ws_token = sys.argv[1:6]
cfg = json.load(open(src, "r", encoding="utf-8"))
append = cfg["builds"][0]["sdkconfig_append"]
if silent == "1":
    append.append("CONFIG_DOULI_SILENT_TEST_DEFAULT=y")
if ws_url:
    append.append(f'CONFIG_DOULI_OVERRIDE_WS_URL="{ws_url}"')
if ws_token:
    append.append(f'CONFIG_DOULI_OVERRIDE_WS_TOKEN="{ws_token}"')
json.dump(cfg, open(dst, "w", encoding="utf-8"), indent=4, ensure_ascii=False)
PY
fi

cd "$SOURCE_DIR"
python scripts/build.py waveshare/esp32-s3-audio-board --name esp32-s3-audio-board -c "$CONFIG_NAME"

APP_BIN="$SOURCE_DIR/build/xiaozhi.bin"
APP_SIZE="$(wc -c < "$APP_BIN" | tr -d ' ')"
if (( APP_SIZE > 0x3f0000 )); then
  echo "Application size ($APP_SIZE) exceeds OTA partition (0x3f0000)." >&2
  exit 1
fi

VER="$(sed -n 's/.*set(PROJECT_VER "\([0-9.]*\)").*/\1/p' "$SOURCE_DIR/CMakeLists.txt" | head -n 1)"
mkdir -p "$ARTIFACT_DIR"
SUFFIX=""
if [[ "$SILENT_TEST" == "1" ]]; then
  SUFFIX="-silent"
fi
OUT_BIN="$ARTIFACT_DIR/app-${VER}${SUFFIX}.bin"
cp "$APP_BIN" "$OUT_BIN"
shasum -a 256 "$OUT_BIN"
echo "Build complete: $OUT_BIN ($APP_SIZE bytes). Flash only after verifying partition table & backup."
