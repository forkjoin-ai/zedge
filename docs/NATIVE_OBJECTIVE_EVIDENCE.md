# Zedge native objective — evidence

Canonical design/evidence: `open-source/gnosis/polyglot/docs/design/STATION_NATIVE_HOST.md`.
Operator procedures: `open-source/zedge/docs/NATIVE_RUNBOOK.md`.

## (1) gnosis-uring native app-shell mode

`open-source/x-gnosis/gnosis-uring` takes `--app-file <ts> --app-export handleRequest`; each
request is mapped to `{method,path,query,headers,body}` and the handler returns
`{status,headers,body}`. Native control routes (health/plaintext/json) are preserved.

Evidence: `tools/app_shell_smoke.sh` PASS — native app shell served GET, POST, 404; control
route native; no Node child.

## (2) zedge companion native adapter

`open-source/zedge/companion/src/native-app.ts` exports `handleRequest`, boots once inside the
resident gnexec pool, and dispatches through the x-gnosis HTTP request handler surface.
`/health` reports `hostRuntime: gnosis`.

## (3) streaming / SSE

`/v1/chat/completions` streams `data:` chunks through the native front; the front relays SSE to
the tier shim. Keepalives are legal data chunks on BOTH paths (bare and agentic): the agentic
path runs a single-shot completion, so it emits an assistant-role preamble plus empty-delta
heartbeats every 5 s.

Evidence: 184.6 s tool-bearing turn produced 37 data keepalive chunks with TTFB 4 ms.

## (4) launchd cutover, no Node in the serving path

- `ai.forkjoin.zedge.native` -> gnosis-uring :7331 (+ child gnexec --resident-walk). No Node child.
- `ai.forkjoin.zedge.inference.station` -> fat-station :8000 from
  `~/.edgework/bin/zedge-fat-station` (launchd cannot reliably exec rewritten binaries under
  `~/Documents`; cwd is `~/.edgework` for the same reason).
- `ai.forkjoin.zedge.inference.shim` -> openai-server :8080 (tier only). If launchd's node hangs
  opening a Documents script, the watchdog falls back to `~/.edgework/bin/zedge-shim-start.sh`
  (verified by killing the live shim and watching the fallback bring :8080 back).
- `ai.forkjoin.zedge.inference.watchdog` -> 60 s interval: relay-aware restart policy, boot
  warmup, shim fallback.

Process-tree assertion: `ps -o pid,ppid,command` on the :7331 listener shows gnosis-uring and
its gnexec child only; no node/gnode descendants.

## (5) real local inference tier

fat-station serves the 2.7 GB qwen35-4B uncensored q4k knot (32k context, Metal Q4_K grouped
decode, true multic-quant GEMM prefill, parallel attention, state prefix cache). Verified numbers
on the shared host (load recorded in the design doc):

- 1,219-token prompt: cold 49.6 s, warm 0.313 s (prefix HIT) with the GEMM binary.
- Metal GEMM prefill 4.30x isolated / 2.25x end-to-end vs the previous kernel.
- 12,129-token Zed prompt: full-prompt checkpoint captured (848 MB, cap 1.5 GiB).

## (6) wasm32-wasip2 extension

`wasm-tools validate open-source/zedge/extension.wasm` -> valid wasip2 component (zed:extension
world). CLOEXEC set on listeners so spawned servers inherit no stray descriptors.

## (7) end-to-end Zed Agent turn

Live turn on the native listener (Zed -> http://127.0.0.1:7331):

```
prompt telemetry: 7,476 tokens before the agentic layer (system 2,889 + tools 4,578 + chat 9)
station prompt:   12,129 tokens; /forward 128-token chunks; PREFIX CAPTURE 12032 then 12129
decode:           164 single-token forwards, last start_pos=12160; /lm-head 44 ms
client:           no Turn-execution failure in the Zed log
```

Repeatable round-trip gauntlets (both PASS): `tools/app_shell_smoke.sh`,
`scripts/native_app_smoke.sh` (health/ready/models/chat/stream; no Node child).

Tool calls: the qwen35 knot answers tool offers in Qwen native `<function=...>` syntax; the
agentic parser converts it to OpenAI `tool_calls` (`parseToolCalls`), verified live
(`read_file {"path":"/etc/hosts"}`).

## Decode + tool-loop update (rounds 47-48)

- Metal Q5_K/Q6_K decode GEMV deployed live: `dequant-GEMV backend ACTIVE (q4k + q5k + q6k +
  q8_0)`, grouped dispatch now 4 GPU GEMVs. Decode ~150-190 ms/token (was ~300), ~1.8x;
  32-token generation 12.9 s end-to-end including first-request warmup.
- A pre-existing memory-unsafety in the grouped prefill GEMM (arena slot `n` floats while the
  kernel writes `n*n_x`) was found on a scratch build, fixed before deploy; live station shows
  zero NaN fallbacks and no crash reports. Previous binary backed up at
  `~/.edgework/bin/zedge-fat-station.prev-decode`.
- Multi-turn tool loop verified through the native front: assistant `tool_calls` + a `tool`
  role result are accepted and answered (HTTP 200, 21.4 s with a cold-ish prompt).

## Open items (honest status)

- Warm-turn timing in the real client after the GEMM + compact-contract deploy still needs an
  operator follow-up turn (server-side cold/warm numbers are measured).
- Shim launchd exec under `~/Documents` remains flaky by design of TCC; the watchdog fallback
  covers it. Moving the shim launcher wholly outside Documents is the durable fix.
- New-thread first-turn cold prefill (~7.5k tokens, minutes) could be eliminated by capturing a
  checkpoint at the shared system+tools boundary; the plumbing needs a capture hint from the
  shim into the host prefill loop (design sketched, deliberately deferred to avoid destabilizing
  the serving path while the operator is testing).
