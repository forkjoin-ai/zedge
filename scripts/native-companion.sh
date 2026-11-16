#!/bin/sh
# native-companion.sh — launchd entrypoint for the native zedge companion.
#
# Runs the native server process (gnosis-uring app-shell mode) serving
# companion/src/native-app.ts on the companion port. If the native pieces are
# missing, it falls back to the Node supervisor so the sidecar still starts —
# the feature gate is the PRESENCE of the native binary + app, not a config flag
# that could drift.
#
# Environment:
#   ZEDGE_COMPANION_PORT   listen port (default 7331)
#   ZEDGE_MOONSHINE_URL    inference tier base URL (default http://127.0.0.1:8080)
#   ZEDGE_URING_BIN        override the gnosis-uring binary path
#   GNEXEC_FETCH_TIMEOUT_MS per-request fetch budget (default 180000)

set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "${SCRIPT_DIR}/../../.." && pwd)
PORT="${ZEDGE_COMPANION_PORT:-7331}"
BIN="${ZEDGE_URING_BIN:-${ROOT}/open-source/x-gnosis/gnosis-uring/target/release/gnosis-uring}"
APP="${ROOT}/open-source/zedge/companion/src/native-app.ts"

export ZEDGE_MOONSHINE_URL="${ZEDGE_MOONSHINE_URL:-http://127.0.0.1:8080}"
export GNEXEC_FETCH_TIMEOUT_MS="${GNEXEC_FETCH_TIMEOUT_MS:-180000}"
export ZEDGE_COMPANION_PORT="${PORT}"

if [ -x "${BIN}" ] && [ -f "${APP}" ]; then
  echo "[zedge-native] serving ${APP} on :${PORT} via ${BIN}"
  exec "${BIN}" --port "${PORT}" --root "${ROOT}" \
    --app-file "${APP}" --app-export handleRequest
fi

echo "[zedge-native] native pieces missing (bin=${BIN} exists=$([ -x "${BIN}" ] && echo yes || echo no), app exists=$([ -f "${APP}" ] && echo yes || echo no)); falling back to the Node supervisor" >&2
exec /opt/homebrew/bin/node "${ROOT}/open-source/zedge/companion/dist/companion-supervisor.mjs"
