# Qwen35 packaged companion runbook

## Build

```bash
cd open-source/zedge/companion
node scripts/build-companion-dist.mjs
```

This writes `dist/companion-entry.mjs`, `dist/companion,` and the bundled
`dist/companion.mjs`. No tsx loader or workspace TS resolution is required at
launch.

## Zero-config launch (preferred)

```bash
cd open-source/zedge/companion
ZEDGE_MODELS=qwen35-4b-uncensored node dist/launch-supervisor.mjs
```

The companion provisions fat-station + the OpenAI shim on free ports, writes
`~/.edgework/zedge-qwen-lane.json`, and every restarted child resolves that
lane lazily. No `NODE_OPTIONS`, `AEON_ROOT`, `ZEDGE_FORKJOIN_URL`,
`ZEDGE_FAT_STATION_URL`, or direct-sidecar flag is required.

## Release build

```bash
a0 run edge-ai:build:release
```

Builds the bundled companion, the `wasm32-wasip1` Zed extension, and refreshes
`extension.wasm`.

## Manual lane (debug)

## Local qwen station + shim

```bash
# station on :8000 (R2 knot, 32 layers, tokenizer URL)
KNOT_HTTP_TENSOR_CACHE_CAPACITY=512 \
KNOT_HTTP_TENSOR_CACHE_BYTES=4294967296 \
KNOT_HTTP_PREFETCH_RESIDENT=1 \
fat-station --knot <qwen35 knot URL> --port 8000 --role both --layers 0..32

# shim on :8081
PORT=8081 FAT_STATION_URL=http://127.0.0.1:8000 \
MODEL_NAME=qwen35-4b-uncensored \
MODEL_ALIASES=gnosis-local,qwen35-4b-uncensored \
TOKENIZER_GGUF_PATH=~/.edgework/tokenizers/qwen35-4b-uncensored/qwen35-4b-uncensored-tokenizer.gguf \
node node_modules/tsx/dist/cli.mjs open-source/gnosis/distributed-inference-host/src/bin/openai-server.ts
```

## Package launch

```bash
cd open-source/zedge/companion
ZEDGE_MODELS=qwen35-4b-uncensored \
ZEDGE_FORKJOIN_URL=http://127.0.0.1:8081 \
ZEDGE_FAT_STATION_URL=http://127.0.0.1:8002 \
node dist/launch-supervisor.mjs
```

The isolated :8002 station keeps the companion's Moonshine repair path from
contending with the :8000 qwen forkjoin station.

## Verify

```bash
curl http://127.0.0.1:7331/health
curl http://127.0.0.1:7331/v1/models
```

Expected: qwen35 appears with `ZEDGE_MODELS`; chat returns content; tool requests
with `auto_tools:false, execute_tools:false` return `tool_calls`.
## Recovery

- Companion restart: the supervisor respawns the child and the child reuses
  `~/.edgework/zedge-qwen-lane.json` (verified ~12 s to healthy).
- Station death: the next request sees a moonshine HTTP failure, force
  reprovisions the lane on new free ports, and retries. Verified with an
  uncached prompt: killed :55646, recovered on :56418/:56419.
- The supervisor allows up to 1440 startup polls for qwen launches so initial
  provisioning is not treated as a failed boot.

## Gates

```bash
a0 run edge-ai:build:release   # companion + wasm extension
a0 run @affectively/zedge-companion:gate:package
a0 run edge-ai:gate:qwen       # dogfood; fails closed on echo/no health
```

Known gaps: long context (>~900 tokens) can exceed the 300 s budget; the
streamed forced-close path can exceed the requested `max_tokens`.
