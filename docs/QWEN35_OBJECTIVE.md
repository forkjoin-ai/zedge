# Qwen35 zedge objective — evidence ledger

Status: local lane implemented and live-verified; full companion typecheck/build
remains blocked by unrelated `open-source/x-gnosis` type errors.

## Verified receipts

| Capability | Evidence |
|---|---|
| Local boot over R2 knot | docs/evidence/qwen35-local-stream.json |
| Per-token stream | docs/evidence/qwen35-local-stream.json |
| Native tool call | docs/evidence/qwen35-local-tool-call.json |
| Thinking disabled | docs/evidence/qwen35-shim-no-think.json |
| Thinking split + no-output retry | docs/evidence/qwen35-no-output-penalty.json |
| Forced `</think>` at budget | docs/evidence/qwen35-forced-close.json |
| Artifact reachability | docs/evidence/qwen35-artifacts.json |
| Thinking budget modes | docs/evidence/qwen35-thinking-budget.json |
| Memory-safe local gate | companion/src/__tests__/qwen35-local-memory.test.ts |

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

## Remaining

1. Full `@affectively/zedge-companion:typecheck` is blocked by unrelated
   type errors across the dependency graph: x-gnosis (mesh-proof-hour Sample
   fields, station-knotgraph d1 calls/RepoStationAddress, native-cron dead
   comparison), apps/docs-app durable unknown access, and aeon-flux
   knotchain-app config/Env mismatches. Each is independent of the qwen35
   lane; fixing them is a separate shared-tree pass.
2. Full zedge build/deploy was not completed for the same dependency-graph
   reason; the local lane itself is verified through the shim.
3. Streaming forced-close path has only been verified non-streaming.
