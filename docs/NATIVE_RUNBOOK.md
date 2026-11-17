# Zedge native runbook

Operational guide for the native Zedge stack (gnosis-uring front + resident gnexec,
fat-station inference tier, OpenAI shim). Design/evidence: `open-source/gnosis/polyglot/docs/design/STATION_NATIVE_HOST.md`.

## What runs what

| port | process | launchd label |
| --- | --- | --- |
| 7331 | `gnosis-uring --app-file .../native-app.ts` + child `gnexec --resident-walk` (no Node) | `ai.forkjoin.zedge.native` |
| 8000 | `fat-station` (run from `~/.edgework/bin/zedge-fat-station`) | `ai.forkjoin.zedge.inference.station` |
| 8080 | `openai-server.ts` shim (Node, inference tier only - never the front) | `ai.forkjoin.zedge.inference.shim` |
| - | watchdog, every 60 s | `ai.forkjoin.zedge.inference.watchdog` |

## Status / restart

```bash
open-source/zedge/scripts/zedge-native-launch-agent.sh status
open-source/zedge/scripts/zedge-inference-launch-agent.sh status
curl -s http://127.0.0.1:7331/health; curl -s http://127.0.0.1:8000/health; curl -s http://127.0.0.1:8080/health
```

Restart tier: `open-source/zedge/scripts/zedge-inference-launch-agent.sh install` (station cold boot ~3 min,
prefetching 2.7 GB of knot weights; the watchdog warms the Metal/host lane afterwards, ~one request).

## Known failure modes and fixes

1. **launchd job runs at ~112 KB RSS with no listener, or logs "pipeline ready" then hangs at 0% CPU**
   - launchd-spawned processes under `~/Documents` block in `dyld open()` or `realpath -> getcwd -> open(".")`
   while TCC re-validates the tree. Fixes now in place: the station runs the copied binary at
   `~/.edgework/bin/zedge-fat-station`, and both station/shim LaunchAgents use
   `WorkingDirectory=~/.edgework`. The shim can still hang when launchd's node opens a script under
   Documents, so the watchdog falls back to `~/.edgework/bin/zedge-shim-start.sh` (nohup, same env)
   when a kickstart does not produce a healthy :8080 within 20 s - verified by killing the shim.
2. **`/v1/models` returns the static catalog** - the native handler could not reach the shim/tier;
   check :8080 health, then station health.
3. **Native health returns nothing while streams are open** - relay-pool starvation. The native
   LaunchAgent sets `GNOSIS_NUM_THREADS=32`; the async `spawn_blocking` pool is FRF-width and every
   SSE relay holds one worker. Do not lower it below the number of concurrent streams Zed can open.
4. **Station wedged (`{"error":"station busy"}`, no relays)** - watchdog restarts after two checks with
   zero shim relays; manual: `launchctl kickstart -k gui/$(id -u)/ai.forkjoin.zedge.inference.station`.
5. **Stale gate after an aborted turn** - same as (4). Never restart the tier while the operator's turn
   is streaming (watchdog refuses when relays > 0 for this reason).
6. **gnexec missing (`resident request failed: Broken pipe`)** - another polyglot build replaced
   `target/release` without rebuilding it. Rebuild: `a0 run '@a0n/gnosis:gnexec:build'`.
7. **Disk is chronically ~99% full** - only regenerable caches may be pruned
   (`a0 cache prune-incremental`, `polyglot/target/debug/{deps,build,incremental}`). `a0 clean --cold`
   reclaims nothing; never delete declared outputs or other agents' working files.

## Diagnostics

- prompt telemetry (durable, tool-carrying turns included): `/tmp/zedge-prompt-telemetry.jsonl`
- exact prompt split for the last measured turn: `/tmp/zedge-prompt-split.jsonl`
- full system prompt / tool schemas from the first measured turn: `/tmp/zedge-prompt-system.txt`,
  `/tmp/zedge-prompt-tools.json`
- prefix cache events: `grep -i prefix /tmp/zedge-inference-station.err.log`
  (`CAPTURE boundary=...` / `HIT boundary=...`)
- watchdog decisions: `/tmp/zedge-inference-watchdog.log`

## Verified numbers (shared host; load recorded in the design doc)

- prefix cache: 1,219-token prompt **cold 49.6 s -> warm 0.313 s** with the GEMM binary
  (111.5 s before it); cross-prompt 8.4x bit-identical.
- Metal decode 1.62x vs CPU; Metal batched prefill (true GEMM, Q4_K/Q5_K/Q6_K) 4.30x on a
  1k prefill in isolation; parallel attention 1.93x on the position-dependent part.
- compact agentic tool contract: -4,653 tokens/turn (keeps tool call format + signatures).
- gauntlets: `tools/app_shell_smoke.sh`, `scripts/native_app_smoke.sh` both PASS (no Node child).

## Client side

Use a fresh Zed thread. `agent.default_profile = zedge-compact` (7 tools) is set in
`~/.config/zed/settings.json`; the repo-root `.rules` is the compact instruction seed. Tool-bearing
turns now emit SSE data keepalives while the single-shot agentic completion runs.
