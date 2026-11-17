#!/bin/sh
# zedge-shim-start.sh - start the OpenAI shim outside launchd.
#
# Why: launchd-spawned node hangs opening a script under ~/Documents (TCC
# re-validation blocks the open for minutes). A shell we own (or the watchdog run
# from ~/.edgework) starts the same command fine. The watchdog calls this when the
# launchd shim cannot come up.
set -eu
REPO=/Users/buley/Documents/Code/monorepo
HOST=${REPO}/open-source/gnosis/distributed-inference-host
PORT=${PORT:-8080}

if lsof -nP -iTCP:${PORT} -sTCP:LISTEN >/dev/null 2>&1; then
  exit 0
fi

cd "${HOME}/.edgework"
nohup env AGENTIC=0 FAT_STATION_URL=http://127.0.0.1:8000 GNOSIS_AMPLITUHEDRON_COORDINATOR=0 HOME="${HOME}" \
  MODEL_ALIASES=gnosis-local MODEL_NAME=qwen35-4b-uncensored MOONSHINE_DISABLE_NATIVE_GENERATE=1 \
  MOONSHINE_MAX_PROMPT_TOKENS=32768 MOONSHINE_PREFILL_WINDOWS=0 MOONSHINE_PROMPT_TELEMETRY=1 \
  MOONSHINE_PROMPT_TELEMETRY_DUMP=1 MOONSHINE_COMPACT_TOOL_PROMPT=1 \
  MOONSHINE_QWEN_PREFIX_CACHE=1 MOONSHINE_SSE_KEEPALIVE_DATA=1 \
  MOONSHINE_PREFIX_CAPTURE_EVERY=${MOONSHINE_PREFIX_CAPTURE_EVERY:-8192} \
  PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin PORT=${PORT} \
  TOKENIZER_GGUF_PATH="${HOME}/.edgework/tokenizers/qwen35-4b-uncensored/qwen35-4b-uncensored-tokenizer.gguf" \
  /opt/homebrew/bin/node "${REPO}/node_modules/tsx/dist/cli.mjs" \
  "${HOST}/src/bin/openai-server.ts" \
  >> /tmp/zedge-inference-shim.out.log 2>> /tmp/zedge-inference-shim.err.log &
echo "zedge-shim-start: started pid $!"
