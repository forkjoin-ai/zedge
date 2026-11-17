#!/bin/sh
# zedge-inference-launch-agent.sh - persistent local inference tier for zedge.
#
# Installs TWO launch agents so the native zedge server always has a real tier:
#   ai.forkjoin.zedge.inference.station   fat-station :8000  (qwen35-4b default)
#   ai.forkjoin.zedge.inference.shim      OpenAI-compatible shim :8080
#
# The station streams its weights through the PUBLIC front door (edge.forkjoin.ai);
# the shim needs a LOCAL tokenizer file (it does not fetch URLs), so the durable
# copy under ~/.edgework/tokenizers is used.
#
# usage: zedge-inference-launch-agent.sh <install|uninstall|status|restart>

set -eu

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "${HERE}/../../.." && pwd)
UID_VALUE=$(id -u)
PLIST_DIR="${HOME}/Library/LaunchAgents"
STATION_LABEL="ai.forkjoin.zedge.inference.station"
SHIM_LABEL="ai.forkjoin.zedge.inference.shim"
STATION_PLIST="${PLIST_DIR}/${STATION_LABEL}.plist"
SHIM_PLIST="${PLIST_DIR}/${SHIM_LABEL}.plist"
WATCHDOG_LABEL="ai.forkjoin.zedge.inference.watchdog"
WATCHDOG_PLIST="${PLIST_DIR}/${WATCHDOG_LABEL}.plist"
WATCHDOG_SRC="${ROOT}/open-source/zedge/scripts/zedge-inference-watchdog.sh"
WATCHDOG_DEST="${HOME}/.edgework/bin/zedge-inference-watchdog.sh"

STATION_BIN="${ROOT}/open-source/gnosis/distributed-inference/target/release/fat-station"
# launchd cannot reliably exec a binary that lives under ~/Documents on this host:
# after the binary is rewritten, dyld's open() of it HANGS for minutes (TCC /
# provenance re-validation), leaving the job running at 112 KB RSS with no
# listener. Running the SAME bytes from ~/.edgework/bin starts immediately.
# So install the station as a copy outside the TCC-protected tree.
STATION_RUNTIME="${HOME}/.edgework/bin/zedge-fat-station"
SHIM_ENTRY="${ROOT}/open-source/gnosis/distributed-inference-host/src/bin/openai-server.ts"
SHIM_CWD="${ROOT}/open-source/gnosis/distributed-inference-host"
TSX_CLI="${ROOT}/node_modules/tsx/dist/cli.mjs"
NODE_BIN="${NODE_BIN:-/opt/homebrew/bin/node}"
MODEL_ID="${ZEDGE_INFERENCE_MODEL:-qwen35-4b-uncensored}"
FRONT_DOOR="https://edge.forkjoin.ai/api/v1/r2/distributed-inference/models"
KNOT_URL="${ZEDGE_INFERENCE_KNOT_URL:-${FRONT_DOOR}/${MODEL_ID}-q4km.knot}"
TOKENIZER_URL="${FRONT_DOOR}/${MODEL_ID}-tokenizer.gguf"
TOKENIZER_PATH="${HOME}/.edgework/tokenizers/${MODEL_ID}/${MODEL_ID}-tokenizer.gguf"
STATION_PORT="${ZEDGE_FAT_STATION_PORT:-8000}"
SHIM_PORT="${ZEDGE_MOONSHINE_PORT:-8080}"

usage() { echo "usage: $0 <install|uninstall|status|restart>" >&2; exit 64; }

port_pids() { lsof -nP -iTCP:"${1}" -sTCP:LISTEN -t 2>/dev/null || true; }
health_code() { curl -s -m 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${1}/health" 2>/dev/null || echo 000; }

kill_tier() {
  for port in "${STATION_PORT}" "${SHIM_PORT}"; do
    for pid in $(port_pids "${port}"); do
      comm=$(ps -p "${pid}" -o comm= 2>/dev/null || true)
      case "${comm}" in
        *fat-station*|*node*|*tsx*)
          echo "zedge-inference: stopping pid ${pid} on :${port} (${comm})"
          kill "${pid}" 2>/dev/null || true
          ;;
        *) echo "zedge-inference: :${port} held by unrelated ${pid} (${comm})" >&2; return 1 ;;
      esac
    done
  done
  i=0
  while [ "${i}" -lt 40 ]; do
    [ -z "$(port_pids "${STATION_PORT}")" ] && [ -z "$(port_pids "${SHIM_PORT}")" ] && return 0
    i=$((i + 1)); sleep 0.25
  done
  return 0
}

write_plists() {
  mkdir -p "${PLIST_DIR}" "$(dirname "${TOKENIZER_PATH}")"
  if [ ! -s "${TOKENIZER_PATH}" ] && [ -f /tmp/qwen35-tokenizer.gguf ]; then
    cp /tmp/qwen35-tokenizer.gguf "${TOKENIZER_PATH}"
  fi
  if [ ! -s "${TOKENIZER_PATH}" ]; then
    echo "zedge-inference: downloading tokenizer -> ${TOKENIZER_PATH}"
    curl -sL -m 180 "${TOKENIZER_URL}" -o "${TOKENIZER_PATH}"
  fi
  [ -s "${TOKENIZER_PATH}" ] || { echo "zedge-inference: tokenizer unavailable" >&2; exit 1; }

  mkdir -p "${HOME}/.edgework/bin"
  cp "${STATION_BIN}" "${STATION_RUNTIME}"
  chmod 755 "${STATION_RUNTIME}"
  cat > "${STATION_PLIST}" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${STATION_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${STATION_RUNTIME}</string>
    <string>--knot</string><string>${KNOT_URL}</string>
    <string>--port</string><string>${STATION_PORT}</string>
    <string>--role</string><string>both</string>
    <string>--layers</string><string>0..32</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <!-- NOT the repo: launchd-spawned processes under ~/Documents can block in
       getcwd()/open(".") when TCC re-validates the tree (observed as a station that
       logs "pipeline ready" then hangs at 0% CPU in realpath->getcwd->open). The
       station takes every path from argv/env, so its cwd can live outside. -->
  <key>WorkingDirectory</key><string>${HOME}/.edgework</string>
  <key>StandardOutPath</key><string>/tmp/zedge-inference-station.out.log</string>
  <key>StandardErrorPath</key><string>/tmp/zedge-inference-station.err.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>${HOME}</string>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>GNOSIS_NUM_THREADS</key><string>6</string>
    <!-- 426 tensors in the 4B knot; 512 was the LRU entry cap and left the cache
         one eviction away from re-scanning the remote knot per token. -->
    <key>KNOT_HTTP_TENSOR_CACHE_CAPACITY</key><string>4096</string>
    <!-- Pin the whole 4B knot resident: 2.4 GB fits this 16 GB box, and it removes
         the per-chunk remote range GETs that made both prefill and decode crawl. -->
    <key>KNOT_HTTP_PIN_ALL</key><string>1</string>
    <!-- Grouped Metal q4k dispatch (qwen35 decode): same-session A/B metal 0.637 vs
         CPU 1.032 s/token (1.62x), quiet 0.336 s/token, parity 1.4e-6, identical
         greedy output. Resident MTLBuffers persist (99.3% hit; 1.5 GB cold only),
         dispatch count/token ~112 vs ~225 one-per-GEMV. CPU kernels remain the
         fallback when the group is refused (MESH_METAL_Q4K=0 disables the GPU lane). -->
    <!-- LIVE measured 2026-11-15 13:31: with MESH_METAL_Q4K=1 the live native path took
         ~123-129 s for a short 8-token answer (~16 s/token), while the CPU arm answers the
         same request in ~11-16 s. The teammate's 0.336 s/token Metal figure came from a
         direct /embed+/forward+/lm-head driver, not this serving path. Keep Metal OFF as
         the default until the live path is re-measured; flip to 1 to experiment. -->
    <!-- Metal lane (q4k). DECODE: grouped dispatch, 1.62x same-session A/B, parity
         1.4e-6. PREFILL: shared-weight batched GEMV (n_batch>=48 gate), 1024-token
         prefill 95.1 s vs CPU 320.7 s = 3.37x, /forward seq128 2.5-3.2x, residual
         parity 5.6e-6, identical greedy output. CPU kernels remain the exact
         fallback; set 0 to disable the whole GPU lane. -->
    <key>MESH_METAL_Q4K</key><string>1</string>
    <!-- qwen35 station-state prefix cache: restore hybrid KV+SSM state at a token
         boundary, so the shared system+tools prefix is skipped on later turns.
         Measured: cross-prompt B-warm 8.4x with bit-identical residual/logits;
         identical 1k prompt warm 184 ms vs 97 s cold; append case 14.4 s vs ~100 s.
         ~119 MB/checkpoint at 1k tokens; 256 MiB LRU cap (raise
         MOONSHINE_QWEN_PREFIX_CACHE_MAX_BYTES for 4k+ prefixes, 4k ~321 MB/entry).
         Rollback: unset here and on the shim. -->
    <key>MOONSHINE_QWEN_PREFIX_CACHE</key><string>1</string>
    <!-- 1.5 GiB: 1k checkpoint ~119 MB; a 17k agent prefix ~1.12 GB
         (52.7 MB + 64 KiB/token + residual). The 256 MiB default refuses the 17k
         capture, which is exactly the turn-to-turn reuse we want. Watch RSS. -->
    <key>MOONSHINE_QWEN_PREFIX_CACHE_MAX_BYTES</key><string>1610612736</string>
    <key>KNOT_HTTP_TENSOR_CACHE_BYTES</key><string>4294967296</string>
    <key>TOKENIZER_GGUF_URL</key><string>${TOKENIZER_URL}</string>
    <key>MOONSHINE_KV_MAX_SEQ_LEN</key><string>32768</string>
  </dict>
</dict>
</plist>
PLIST

  # The watchdog must live OUTSIDE ~/Documents: launchd-spawned /bin/sh was
  # refused 'Operation not permitted' reading a script under Documents (TCC).
  mkdir -p "${HOME}/.edgework/bin"
  cp "${WATCHDOG_SRC}" "${WATCHDOG_DEST}"
  chmod 755 "${WATCHDOG_DEST}"
  # Shim launchd fallback (launchd node hangs opening scripts under Documents).
  SHIM_START_SRC="${ROOT}/open-source/zedge/scripts/zedge-shim-start.sh"
  if [ -f "${SHIM_START_SRC}" ]; then
    cp "${SHIM_START_SRC}" "${HOME}/.edgework/bin/zedge-shim-start.sh"
    chmod 755 "${HOME}/.edgework/bin/zedge-shim-start.sh"
  fi
  cat > "${WATCHDOG_PLIST}" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${WATCHDOG_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>${WATCHDOG_DEST}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>60</integer>
  <key>WorkingDirectory</key><string>${HOME}/.edgework</string>
  <key>StandardOutPath</key><string>/tmp/zedge-inference-watchdog.out.log</string>
  <key>StandardErrorPath</key><string>/tmp/zedge-inference-watchdog.err.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>${HOME}</string>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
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
    <string>${NODE_BIN}</string>
    <string>${TSX_CLI}</string>
    <string>${SHIM_ENTRY}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>WorkingDirectory</key><string>${HOME}/.edgework</string>
  <key>StandardOutPath</key><string>/tmp/zedge-inference-shim.out.log</string>
  <key>StandardErrorPath</key><string>/tmp/zedge-inference-shim.err.log</string>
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
    <key>TOKENIZER_GGUF_PATH</key><string>${TOKENIZER_PATH}</string>
    <key>MOONSHINE_SSE_KEEPALIVE_DATA</key><string>1</string>
    <key>MOONSHINE_PROMPT_TELEMETRY</key><string>1</string>
    <!-- Capture the head of the first system message once, so we can see whether the
         ~17k prompt is rules text or tool schemas (file: /tmp/zedge-prompt-head.txt). -->
    <key>MOONSHINE_PROMPT_TELEMETRY_DUMP</key><string>1</string>
    <!-- Compact agentic tool contract: the JSON tool schemas already reach the model;
         formatToolsForPrompt was re-describing every tool and parameter in prose
         (+4,653 tokens on a measured 7-tool Zed turn). Keeps call format + signatures. -->
    <key>MOONSHINE_COMPACT_TOOL_PROMPT</key><string>1</string>
    <!-- Early prefix boundary: lets a NEW thread resume at the shared
         system+tools prefix instead of a full cold prefill. -->
    <key>MOONSHINE_PREFIX_CAPTURE_EVERY</key><string>8192</string>
    <!-- Force the host-orchestrated /embed + /forward pipeline. The native /generate
         path slices qwen35 prefill into QWEN35_TARGET_CHUNK_CAPACITY=8-row chunks, which
         sit below the Metal batched-GEMV gate (n_batch>=48) and therefore run on CPU.
         The /forward path uses 128-row chunks and takes the GPU (3.37x on 1024 tokens,
         parity 5.6e-6). Remove this line to go back to native generate. -->
    <key>MOONSHINE_DISABLE_NATIVE_GENERATE</key><string>1</string>
    <key>MOONSHINE_QWEN_PREFIX_CACHE</key><string>1</string>
  </dict>
</dict>
</plist>
PLIST
}

case "${1:-}" in
  install)
    [ -x "${STATION_BIN}" ] || { echo "missing ${STATION_BIN}; build with a0 run 'distributed-inference-gnosis:build-fat-station'" >&2; exit 1; }
    [ -f "${SHIM_ENTRY}" ] || { echo "missing ${SHIM_ENTRY}" >&2; exit 1; }
    [ -f "${TSX_CLI}" ] || { echo "missing tsx ${TSX_CLI}" >&2; exit 1; }
    launchctl bootout "gui/${UID_VALUE}/${WATCHDOG_LABEL}" 2>/dev/null || true
    launchctl bootout "gui/${UID_VALUE}/${SHIM_LABEL}" 2>/dev/null || true
    launchctl bootout "gui/${UID_VALUE}/${STATION_LABEL}" 2>/dev/null || true
    kill_tier || true
    write_plists
    # launchd occasionally returns EIO on an immediate bootstrap after bootout;
    # retry a few times before giving up (observed: "Bootstrap failed: 5:
    # Input/output error" right after a restart, leaving the tier down).
    bootstrap_retry() {
      n=0
      while [ "$n" -lt 4 ]; do
        if launchctl bootstrap "gui/${UID_VALUE}" "$1" 2>/tmp/.zedge-bootstrap.err; then
          return 0
        fi
        n=$((n + 1))
        sleep 1
      done
      echo "zedge-inference: bootstrap failed for $1: $(cat /tmp/.zedge-bootstrap.err 2>/dev/null)" >&2
      return 1
    }
    bootstrap_retry "${STATION_PLIST}" || true
    bootstrap_retry "${SHIM_PLIST}" || true
    bootstrap_retry "${WATCHDOG_PLIST}" || true
    launchctl kickstart -k "gui/${UID_VALUE}/${STATION_LABEL}" 2>/dev/null || true
    launchctl kickstart -k "gui/${UID_VALUE}/${SHIM_LABEL}" 2>/dev/null || true
    echo "zedge-inference: waiting for station :${STATION_PORT} (cold start ~60s)"
    i=0
    while [ "${i}" -lt 240 ]; do
      [ "$(health_code "${STATION_PORT}")" = "200" ] && break
      i=$((i + 1)); sleep 1
    done
    echo "zedge-inference: waiting for shim :${SHIM_PORT}"
    i=0
    while [ "${i}" -lt 120 ]; do
      [ "$(health_code "${SHIM_PORT}")" = "200" ] && break
      i=$((i + 1)); sleep 1
    done
    echo "zedge-inference: station=$(health_code "${STATION_PORT}") shim=$(health_code "${SHIM_PORT}")"
    ;;
  uninstall)
    launchctl bootout "gui/${UID_VALUE}/${WATCHDOG_LABEL}" 2>/dev/null || true
    launchctl bootout "gui/${UID_VALUE}/${SHIM_LABEL}" 2>/dev/null || true
    launchctl bootout "gui/${UID_VALUE}/${STATION_LABEL}" 2>/dev/null || true
    rm -f "${SHIM_PLIST}" "${STATION_PLIST}" "${WATCHDOG_PLIST}"
    echo "zedge-inference: removed both agents (tokenizer kept at ${TOKENIZER_PATH})"
    ;;
  restart)
    kill_tier || true
    launchctl kickstart -k "gui/${UID_VALUE}/${STATION_LABEL}" 2>/dev/null || true
    sleep 2
    launchctl kickstart -k "gui/${UID_VALUE}/${SHIM_LABEL}" 2>/dev/null || true
    echo "zedge-inference: restarted"
    ;;
  status)
    echo "station agent:"; launchctl print "gui/${UID_VALUE}/${STATION_LABEL}" 2>/dev/null | grep -E 'state =|pid =' | head -2 || echo "  not loaded"
    echo "shim agent:"; launchctl print "gui/${UID_VALUE}/${SHIM_LABEL}" 2>/dev/null | grep -E 'state =|pid =' | head -2 || echo "  not loaded"
    echo "watchdog agent:"; launchctl print "gui/${UID_VALUE}/${WATCHDOG_LABEL}" 2>/dev/null | grep -E 'state =|runs =' | head -2 || echo "  not loaded"
    echo "station :${STATION_PORT} -> $(health_code "${STATION_PORT}")"
    echo "shim    :${SHIM_PORT} -> $(health_code "${SHIM_PORT}")"
    ;;
  *) usage ;;
esac
