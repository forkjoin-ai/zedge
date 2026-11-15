# Qwen35 zedge objective — evidence ledger

Status: local lane implemented and live-verified; packaged companion dist builds,
starts on :7331, and exposes qwen35-4b-uncensored in the gated picker. The
full workspace dependency graph still has unrelated failures.

## Verified receipts

| Capability | Evidence |
|---|---|
| Local boot over R2 knot | docs/evidence/qwen35-local-stream.json |
| Per-token stream | docs/evidence/qwen35-local-stream.json |
| Native tool call | docs/evidence/qwen35-local-tool-call.json |
| Thinking disabled | docs/evidence/qwen35-shim-no-think.json |
| Thinking split + no-output retry | docs/evidence/qwen35-no-output-penalty.json |
| Forced `</think>` at budget (non-stream + stream) | docs/evidence/qwen35-forced-close.json, qwen35-stream-forced-close.json |
| Artifact reachability | docs/evidence/qwen35-artifacts.json |
| Thinking budget modes | docs/evidence/qwen35-thinking-budget.json |
| Memory-safe local gate | companion/src/__tests__/qwen35-local-memory.test.ts |
| Packaged companion build + health + picker | docs/evidence/qwen35-packaged-companion.json |
| Package build without unrelated graph | docs/evidence/qwen35-build-nodeps.json |
| Qwen lane test sweep | docs/evidence/qwen35-tests-pass.json |

## Boot contract

- knot URL: edgework-web qwen35-4b-uncensored-q4km.knot
- tokenizer URL materialized to ~/.edgework/tokenizers/qwen35-4b-uncensored/
- layers 0..32 (HTTP knots have no local metadata; default 22 is wrong)
- HTTP tensor cache 512 entries / 4 GiB / resident prefetch
- 12 GiB RAM minimum before the local lane is selected

## Tool path

Offering tools defaults to the agentic loop. zedge sends
`auto_tools:false, execute_tools:false` so qwen-chatml stays on the native
parser path and returns `tool_calls` instead of executing them.

## Packaging

- `dist/companion-entry.mjs` invokes `main()`; the supervisor prefers it.
- relative bitwise modules are bundled instead of externalized.
- packaged launch verified with `AEON_ROOT`, `ZEDGE_COMPANION_USE_DIST=1`,
  `ZEDGE_ALLOW_DIRECT_SIDECAR=1`, and `NODE_OPTIONS=--import tsx`.

## Remaining

1. The full a0 dependency graph still fails on unrelated targets
   (`@a0n/aeon`, `@a0n/dash`, `@a0n/gnosis:typecheck`,
   `@a0n/voice-stt`, `@a0n/voice-tts`); package-level build and launch are
   verified independently.
