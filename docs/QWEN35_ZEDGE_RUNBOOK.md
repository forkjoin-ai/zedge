# Qwen35 packaged companion runbook

## Build

```bash
cd open-source/zedge/companion
node scripts/build-companion-dist.mjs
```

This writes `dist/companion-entry.mjs`, `dist/companion,` and the bundled
`dist/companion.mjs`. No tsx loader or workspace TS resolution is required at
launch.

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
