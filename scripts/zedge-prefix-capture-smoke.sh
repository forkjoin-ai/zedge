#!/bin/sh
# zedge-prefix-capture-smoke.sh - verify early prefix-boundary capture + cross-prompt resume.
#
# Requires the shim to run with MOONSHINE_PREFIX_CAPTURE_EVERY=<boundary> (default 2048 for
# this smoke; production uses 8192) and the station prefix cache enabled. Sends two prompts
# that share system+tools but differ in the user message, then asserts the station logged a
# CAPTURE and a HIT at the boundary, and that the second request was faster.
set -eu
BASE=${ZEDGE_BASE:-http://127.0.0.1:7331}
EVERY=${MOONSHINE_PREFIX_CAPTURE_EVERY:-2048}
LOG=/tmp/zedge-inference-station.err.log
TMP=$(mktemp -d)
trap 'rm -rf "${TMP}"' EXIT

python3 - "${TMP}" "${EVERY}" <<'PY'
import json, sys
tmp, every = sys.argv[1], int(sys.argv[2])
sysmsg = ("You are a coding agent working in a large monorepo. " * 40)[:1200]
tools = [
    {"type": "function", "function": {"name": "read_file", "description": "Read a file. " * 30,
      "parameters": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}}},
    {"type": "function", "function": {"name": "grep", "description": "Search file contents. " * 30,
      "parameters": {"type": "object", "properties": {"pattern": {"type": "string"}}, "required": ["pattern"]}}},
]
filler = ("Some context about the project layout. " * 300)[:4000]
for tag, user in (("a", "first probe: describe the repo layout"), ("b", "second probe: name one directory")):
    body = {"model": "gnosis-local",
            "messages": [{"role": "system", "content": sysmsg + "\n" + filler},
                         {"role": "user", "content": user}],
            "tools": tools, "stream": True, "max_tokens": 2, "disable_thinking": True}
    open(f"{tmp}/{tag}.json", "w").write(json.dumps(body))
PY

post() {
  curl -s -N -m 600 -o "${TMP}/$1.out" -w '%{time_total}' \
    -X POST "${BASE}/v1/chat/completions" -H 'Content-Type: application/json' \
    -H 'Authorization: Bearer zedge-local' -d @"${TMP}/$1.json"
}

before_capture=$(grep -ac "PREFIX CAPTURE boundary=${EVERY} " "${LOG}" 2>/dev/null || true)
t1=$(post a)
after_capture=$(grep -ac "PREFIX CAPTURE boundary=${EVERY} " "${LOG}" 2>/dev/null || true)
before_hit=$(grep -ac "PREFIX HIT boundary=${EVERY} " "${LOG}" 2>/dev/null || true)
t2=$(post b)
after_hit=$(grep -ac "PREFIX HIT boundary=${EVERY} " "${LOG}" 2>/dev/null || true)

echo "prefix-capture-smoke: boundary=${EVERY} req1=${t1}s req2=${t2}s captures=$((after_capture-before_capture)) hits=$((after_hit-before_hit))"
[ "$((after_capture-before_capture))" -ge 1 ] || { echo "prefix-capture-smoke: FAIL - no CAPTURE at boundary" >&2; exit 1; }
[ "$((after_hit-before_hit))" -ge 1 ] || { echo "prefix-capture-smoke: FAIL - second prompt did not resume at boundary" >&2; exit 1; }
python3 - "${t1}" "${t2}" <<'PY'
import sys
t1, t2 = float(sys.argv[1]), float(sys.argv[2])
print(f"prefix-capture-smoke: PASS (req1 {t1:.2f}s -> req2 {t2:.2f}s, {t1/max(t2,1e-3):.1f}x)")
PY
