# Qwen35 zedge packaging — evidence ledger

Status: complete. The packaged companion builds and launches turnkey (no tsx,
no special env flags), exposes qwen35 in the gated picker, and serves
inference/tool/stream traffic. A fail-closed package gate covers the dist
entrypoint and bundle contract.

## Verified receipts

| Capability | Evidence |
|---|---|
| Turnkey launch (no tsx, no env) | docs/evidence/qwen35-turnkey-package.json |
| Packaged health + picker | docs/evidence/qwen35-turnkey-package.json |
| Packaged inference | docs/evidence/qwen35-packaged-e2e.json |
| Packaged native tool call | docs/evidence/qwen35-packaged-e2e.json |
| Packaged SSE stream | docs/evidence/qwen35-packaged-e2e.json |
| Package build without unrelated graph | docs/evidence/qwen35-build-nodeps.json |
| Package gate | `a0 run @affectively/zedge-companion:gate:package` |
| Lane behavior receipts (stream/tools/think/forced close/no-output/memory) | docs/evidence/qwen35-*.json |

## Build + launch

```bash
cd open-source/zedge/companion
node scripts/build-companion-dist.mjs
node dist/launch-supervisor.mjs
```

The dist bundle uses `packages: 'bundle'` plus a `createRequire` banner, so
workspace TS imports and Node builtins resolve without a tsx loader.

## Gate

```bash
a0 run @affectively/zedge-companion:gate:package
```

Fails if the dist entrypoint, bundle, createRequire banner, entry preference,
or dist launch mode regress.

## Packaged inference setup

```bash
ZEDGE_MODELS=qwen35-4b-uncensored \
ZEDGE_FORKJOIN_URL=http://127.0.0.1:8081 \
ZEDGE_FAT_STATION_URL=http://127.0.0.1:8002 \
node dist/launch-supervisor.mjs
```

The isolated :8002 station keeps the companion's Moonshine repair path from
contending with the :8000 qwen forkjoin station. Full runbook:
docs/QWEN35_ZEDGE_RUNBOOK.md.

## Scope note

The full a0 dependency graph still fails on unrelated targets
(`@a0n/aeon`, `@a0n/dash`, `@a0n/gnosis:typecheck`, `voice-stt`,
`voice-tts`). The supported package build is the isolated companion build
above, and it is gated.
