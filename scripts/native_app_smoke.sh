#!/bin/sh
# native_app_smoke.sh — repeatable native HTTP gauntlet for the zedge API.
#
# Starts the shipped native gnosis-uring binary in app-shell mode with
# companion/src/native-app.ts, points it at a local stub inference tier, and
# asserts the OpenAI-compatible surface Zed uses:
#   GET  /health               -> 200, hostRuntime "gnosis"
#   GET  /probe/ready          -> 200, ready
#   GET  /v1/models            -> 200, object=list with data
#   POST /v1/chat/completions  -> 200 JSON proxied from the tier (stream:false)
#   POST /v1/chat/completions  -> 200 text/event-stream with [DONE] (stream:true)
# and that NO Node process appears under the native server.
#
# Usage: scripts/native_app_smoke.sh [path/to/gnosis-uring]

set -eu

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "${HERE}/../../.." && pwd)
BIN="${1:-${ROOT}/open-source/x-gnosis/gnosis-uring/target/release/gnosis-uring}"
APP="${ROOT}/open-source/zedge/companion/src/native-app.ts"
PORT="${ZEDGE_NATIVE_SMOKE_PORT:-17446}"
STUB_PORT="${ZEDGE_NATIVE_STUB_PORT:-17447}"

[ -x "${BIN}" ] || { echo "native_app_smoke: gnosis-uring missing at ${BIN}" >&2; exit 127; }
[ -f "${APP}" ] || { echo "native_app_smoke: native app missing at ${APP}" >&2; exit 127; }

WORK=$(mktemp -d "${TMPDIR:-/tmp}/zedge-native-smoke.XXXXXX")
SERVER_PID=""
STUB_PID=""
cleanup() {
  [ -n "${SERVER_PID}" ] && kill "${SERVER_PID}" 2>/dev/null || true
  [ -n "${STUB_PID}" ] && kill "${STUB_PID}" 2>/dev/null || true
  rm -rf "${WORK}"
}
trap cleanup EXIT INT TERM

cat > "${WORK}/stub.py" <<'PY'
import json
from http.server import BaseHTTPRequestHandler, HTTPServer

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a):
        pass
    def _send(self, code, ctype, body):
        data = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def do_GET(self):
        self._send(200, "application/json", json.dumps({"object": "list", "data": [{"id": "stub-model", "object": "model"}]}))
    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        payload = json.loads(self.rfile.read(n).decode() or "{}")
        if payload.get("stream"):
            chunks = [
                'data: {"choices":[{"delta":{"content":"hel"}}]}\n\n',
                'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
                'data: [DONE]\n\n',
            ]
            self._send(200, "text/event-stream", "".join(chunks))
        else:
            self._send(200, "application/json", json.dumps({
                "id": "chatcmpl-stub", "object": "chat.completion",
                "choices": [{"index": 0, "message": {"role": "assistant", "content": "hello"}, "finish_reason": "stop"}],
            }))

HTTPServer(("127.0.0.1", int(__import__("os").environ["STUB_PORT"])), H).serve_forever()
PY

echo "native_app_smoke: starting stub inference on :${STUB_PORT}"
STUB_PORT="${STUB_PORT}" python3 "${WORK}/stub.py" >"${WORK}/stub.log" 2>&1 &
STUB_PID=$!

# Wait for the stub tier before the native server proxies to it: on a loaded host
# the native handler can answer /v1/models before python's stub is accepting, and
# that surfaces as the static fallback catalog (a false failure of the proxy check).
stub_ready=0
j=0
while [ "${j}" -lt 200 ]; do
  if curl -sf -m 1 "http://127.0.0.1:${STUB_PORT}/v1/models" >/dev/null 2>&1; then stub_ready=1; break; fi
  j=$((j + 1)); sleep 0.1
done
[ "${stub_ready}" -eq 1 ] || { echo "native_app_smoke: stub inference not ready" >&2; cat "${WORK}/stub.log" >&2 || true; exit 1; }

echo "native_app_smoke: starting native zedge app shell on :${PORT}"
ZEDGE_MOONSHINE_URL="http://127.0.0.1:${STUB_PORT}" "${BIN}" --port "${PORT}" --root "${WORK}" \
  --app-file "${APP}" --app-export handleRequest >"${WORK}/server.log" 2>&1 &
SERVER_PID=$!

ready=0
i=0
# 120 s budget: resident gnexec spawn/extract under shared-host load can take tens
# of seconds; the gauntlet asserts correctness, not startup latency.
while [ "${i}" -lt 1200 ]; do
  if curl -sf -m 1 "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then ready=1; break; fi
  i=$((i + 1)); sleep 0.1
done
[ "${ready}" -eq 1 ] || { echo "native_app_smoke: server not ready" >&2; cat "${WORK}/server.log" >&2; exit 1; }

fail() {
  echo "native_app_smoke: FAIL - $1" >&2
  echo "--- server log ---" >&2; cat "${WORK}/server.log" >&2 || true
  exit 1
}

HEALTH=$(curl -sf -m 10 "http://127.0.0.1:${PORT}/health") || fail "GET /health"
echo "${HEALTH}" | grep -q '"hostRuntime":"gnosis"' || fail "not the native runtime: ${HEALTH}"

READY=$(curl -sf -m 10 "http://127.0.0.1:${PORT}/probe/ready") || fail "GET /probe/ready"
echo "${READY}" | grep -q '"ready":true' || fail "probe not ready: ${READY}"

MODELS=$(curl -sf -m 10 "http://127.0.0.1:${PORT}/v1/models") || fail "GET /v1/models"
echo "${MODELS}" | grep -q '"object":"list"' || fail "models list shape: ${MODELS}"
# The native handler proxies the LIVE tier /v1/models (it no longer serves a
# hardcoded catalog); this smoke tier advertises stub-model, so that is the id
# that must arrive through the native hop.
echo "${MODELS}" | grep -q '"stub-model"' || fail "live model catalog not proxied: ${MODELS}"

CHAT=$(curl -sf -m 30 -X POST "http://127.0.0.1:${PORT}/v1/chat/completions" \
  -H 'Content-Type: application/json' -H 'Authorization: Bearer zedge-local' \
  -d '{"model":"stub-model","messages":[{"role":"user","content":"hi"}],"stream":false}') \
  || fail "POST /v1/chat/completions (non-stream)"
echo "${CHAT}" | grep -q 'chat.completion' || fail "chat completion shape: ${CHAT}"

STREAM_TYPE=$(curl -s -m 30 -o "${WORK}/stream.txt" -w '%{content_type}' -X POST \
  "http://127.0.0.1:${PORT}/v1/chat/completions" \
  -H 'Content-Type: application/json' \
  -d '{"model":"stub-model","messages":[{"role":"user","content":"hi"}],"stream":true}') \
  || fail "POST /v1/chat/completions (stream)"
echo "${STREAM_TYPE}" | grep -q 'text/event-stream' || fail "stream content type was ${STREAM_TYPE}"
grep -q '^data: .*\[DONE\]' "${WORK}/stream.txt" || fail "stream missing [DONE]"

if ps -eo ppid,command | awk -v pid="${SERVER_PID}" '$1 == pid' | grep -q '[n]ode'; then
  fail "a Node process appeared under the native server"
fi

echo "native_app_smoke: PASS (native zedge API: health/ready/models/chat/stream; no Node child)"
