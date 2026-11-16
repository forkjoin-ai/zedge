#!/bin/sh
# zedge-inference-fast-tier.sh - optional SMALL-model tier for large prompts.
#
# Large Zed agent contexts pay minutes of 4B CPU prefill. This tier runs
# qwen2.5-0.5b on :8001 behind an OpenAI-compatible shim on :8081, so the native
# relay can route LARGE streaming requests there and keep 4B for short prompts.
#
# It is opt-in twice: this installer must be run, AND the native agent must be
# reinstalled with --sse-upstream-small-port 8081 plus a body-size threshold.
# Nothing here changes the default 4B tier.
#
# usage: zedge-inference-fast-tier.sh <install|uninstall|status>

set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "${HERE}/../../.." && pwd)
UID_VALUE=$(id -u)
PLIST_DIR="${HOME}/Library/LaunchAgents"
STATION_LABEL=ai.forkjoin.zedge.fast.station
SHIM_LABEL=ai.forkjoin.zedge.fast.shim
STATION_PLIST="${PLIST_DIR}/${STATION_LABEL}.plist"
SHIM_PLIST="${PLIST_DIR}/${SHIM_LABEL}.plist"
STATION_BIN="${ROOT}/open-source/gnosis/distributed-inference/target/release/fat-station"
SHIM_ENTRY="${ROOT}/open-source/gnosis/distributed-inference-host/src/bin/openai-server.ts"
SHIM_CWD="${ROOT}/open-source/gnosis/distributed-inference-host"
TSX_CLI="${ROOT}/node_modules/tsx/dist/cli.mjs"
NODE_BIN="${NODE_BIN:-/opt/homebrew/bin/node}"
FRONT_DOOR="https://edge.forkjoin.ai/api/v1/r2/distributed-inference/models"
MODEL_ID=qwen2.5-0.5b
KNOT_URL="${FRONT_DOOR}/${MODEL_ID}.knot"
TOKENIZER_URL="${FRONT_DOOR}/qwen-tokenizer.gguf"
TOKENIZER_PATH="${HOME}/.edgework/tokenizers/qwen2.5/qwen-tokenizer.gguf"
STATION_PORT=8001
SHIM_PORT=8081

health() { curl -s -m 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$1/health" 2>/dev/null || echo 000; }
port_pids() { lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null || true; }
kp() { launchctl kickstart -k "gui/$UID_VALUE/$1" 2>/dev/null || true; }

case "${1:-}" in
  install)
    [ -x "${STATION_BIN}" ] || { echo "missing fat-station build" >&2; exit 1; }
    [ -f "${TSX_CLI}" ] || { echo "missing tsx" >&2; exit 1; }
    mkdir -p "$(dirname "${TOKENIZER_PATH}")"
    if [ ! -s "${TOKENIZER_PATH}" ]; then
      echo "fast-tier: downloading qwen tokenizer"
      curl -sL -m 180 "${TOKENIZER_URL}" -o "${TOKENIZER_PATH}"
    fi
    [ -s "${TOKENIZER_PATH}" ] || { echo "tokenizer unavailable" >&2; exit 1; }
    launchctl bootout "gui/${UID_VALUE}/${SHIM_LABEL}" 2>/dev/null || true
    launchctl bootout "gui/${UID_VALUE}/${STATION_LABEL}" 2>/dev/null || true
    for p in "${STATION_PORT}" "${SHIM_PORT}"; do for pid in $(port_pids "$p"); do kill "$pid" 2>/dev/null || true; done; done
    cat > "${STATION_PLIST}" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${STATION_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${STATION_BIN}</string>
    <string>--knot</string><string>${KNOT_URL}</string>
    <string>--port</string><string>${STATION_PORT}</string>
    <string>--role</string><string>both</string>
    <string>--layers</string><string>0..24</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>WorkingDirectory</key><string>${ROOT}</string>
  <key>StandardOutPath</key><string>/tmp/zedge-fast-station.out.log</string>
  <key>StandardErrorPath</key><string>/tmp/zedge-fast-station.err.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>${HOME}</string>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>GNOSIS_NUM_THREADS</key><string>4</string>
    <key>KNOT_HTTP_TENSOR_CACHE_CAPACITY</key><string>256</string>
    <key>KNOT_HTTP_TENSOR_CACHE_BYTES</key><string>1073741824</string>
    <key>TOKENIZER_GGUF_URL</key><string>${TOKENIZER_URL}</string>
    <key>MOONSHINE_KV_MAX_SEQ_LEN</key><string>32768</string>
  </dict>
</dict>
</plist>
PLIST
    cat > "${SHIM_PLIST}" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${SHIM_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string><string>${TSX_CLI}</string><string>${SHIM_ENTRY}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>WorkingDirectory</key><string>${SHIM_CWD}</string>
  <key>StandardOutPath</key><string>/tmp/zedge-fast-shim.out.log</string>
  <key>StandardErrorPath</key><string>/tmp/zedge-fast-shim.err.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>${HOME}</string>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>FAT_STATION_URL</key><string>http://127.0.0.1:${STATION_PORT}</string>
    <key>PORT</key><string>${SHIM_PORT}</string>
    <key>MODEL_NAME</key><string>${MODEL_ID}</string>
    <key>MODEL_ALIASES</key><string>gnosis-local</string>
    <key>AGENTIC</key><string>0</string>
    <key>GNOSIS_AMPLITUHEDRON_COORDINATOR</key><string>0</string>
    <key>MOONSHINE_PREFILL_WINDOWS</key><string>0</string>
    <key>MOONSHINE_MAX_PROMPT_TOKENS</key><string>32768</string>
    <key>MOONSHINE_SSE_KEEPALIVE_DATA</key><string>1</string>
    <key>TOKENIZER_GGUF_PATH</key><string>${TOKENIZER_PATH}</string>
  </dict>
</dict>
</plist>
PLIST
    launchctl bootstrap "gui/${UID_VALUE}" "${STATION_PLIST}"
    launchctl bootstrap "gui/${UID_VALUE}" "${SHIM_PLIST}"
    kp "${STATION_LABEL}"
    kp "${SHIM_LABEL}"
    echo "fast-tier: installing; waiting for station :${STATION_PORT}"
    i=0
    while [ "$i" -lt 240 ]; do [ "$(health "${STATION_PORT}")" = "200" ] && break; i=$((i + 1)); sleep 1; done
    i=0
    while [ "$i" -lt 120 ]; do [ "$(health "${SHIM_PORT}")" = "200" ] && break; i=$((i + 1)); sleep 1; done
    echo "fast-tier: station=$(health "${STATION_PORT}") shim=$(health "${SHIM_PORT}")"
    ;;
  uninstall)
    launchctl bootout "gui/${UID_VALUE}/${SHIM_LABEL}" 2>/dev/null || true
    launchctl bootout "gui/${UID_VALUE}/${STATION_LABEL}" 2>/dev/null || true
    rm -f "${SHIM_PLIST}" "${STATION_PLIST}"
    echo "fast-tier: removed (tokenizer kept)"
    ;;
  status)
    echo "fast station :${STATION_PORT} -> $(health "${STATION_PORT}")"
    echo "fast shim    :${SHIM_PORT} -> $(health "${SHIM_PORT}")"
    ;;
  *) echo "usage: $0 <install|uninstall|status>" >&2; exit 64 ;;
esac
