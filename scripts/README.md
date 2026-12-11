# zedge scripts

Parent: [Zedge](../README.md)

## Scope

Small operator-facing scripts that support local Zedge setup and launch behavior.

*Terms used here: **Gnosis** (the graph-first language and compiler).*

*Terms used here: **gnode** (the TypeScript door to the Gnosis runtime).*

*Terms used here: **monster** (the native GG walker), **Edgework** (the compute/replay network).*

## Files

- `run-mcp-with-supervisor.sh` is the Zed context-server entrypoint: if `http://127.0.0.1:7331/health` is down, it starts `companion-supervisor.ts` in the background, waits for health, then `exec`s the MCP stdio bridge. Zed Agent uses OpenAI-compatible HTTP to that port directly (not MCP), so users who rely on Agent alone should also use `companion-launch-agent.sh` or run the supervisor manually.
- `companion-launch-agent.sh` manages the macOS launch agent for the companion sidecar (`install`, `status`, `logs`, `stop`, `kill`, `restart`, `uninstall`). **`kill`** unloads launchd and **SIGKILL**s anything still listening on **:7331** (manual supervisor too). **`restart`** runs **`kill`** then reinstalls/bootstrap from the plist if present (`pnpm run zedge:restart` at repo root). The plist runs **`node` + `gnode.js` + `companion-supervisor.ts`** with `WorkingDirectory` = monorepo root (no `pnpm` in launchd PATH) and uses the gnode compiler host for its source fallback without a tsx preload. Because Zed's OpenAI-compatible provider currently requires some provider key even for localhost, install/start seeds a non-secret `ZEDGE_API_KEY=zedge-local` launch environment value for Zed and writes `ai.forkjoin.zedge.sidecar.zed-env.plist` to restore that placeholder after OS reloads. Existing non-empty `ZEDGE_API_KEY` values are left alone, and the companion ignores the placeholder as real Edgework auth. `uninstall` removes the helper and unsets the key only when it still matches the placeholder. It tries **`launchctl bootstrap` in `gui` then `user` domain**, waits after `bootout` (avoids EIO), validates the plist with **`plutil -lint`**, falls back to **`launchctl load -w`** if bootstrap fails, and stores the working domain in `~/.edgework/zedge-launchd-domain`. Older versions used **`launchctl disable`** during stop, which could leave the next **`bootstrap`** failing with **Input/output error** — that path is removed. If an older plist used `pnpm` and never loaded, run `pnpm run zedge:launch-agent:uninstall` then `pnpm run zedge:launch-agent:install` again.
- `generate-settings.ts` fetches the live Zedge model catalog when it can, then prints a Zed provider settings snippet plus the local companion start hint. The companion snippet follows the Moonshine catalog and does not reintroduce the retired `wasm-local` picker entry.
- `run-companion-tests.mjs` is the `edge-ai:test`/`test:all`/`test:e2e` runner. It discovers the companion `*.test.ts` files in the checkout (excluding e2e unless `--e2e` is passed), then drives them through the sovereign `scripts/monster.mjs test` runner with bounded argv. It replaces the earlier `find | sort | xargs pnpm run monster -- test` spellings, which the native a0 dispatcher refuses as an opaque shell pipeline. Explicit file paths may be passed instead of discovery, which is what `a0 test <project> --suite` uses.
- `run-ts-entry.sh` is the repo-local TypeScript entrypoint launcher used by the extension. It routes the companion, supervisor, MCP bridge, and other TypeScript entrypoints through Monster and the checked-in gnode compiler host. Known service entries invoke `main`; literal arguments and explicit `ZEDGE_NODE_RUNTIME` selection are preserved. No tsx loader is required. See [the qualification checkpoint](TS_RUNTIME_PLAN.md).

## Limitations

- **An internal directory of `zedge`.** It ships no surface of its own: the app's page owns the contract, and this one describes what lives here.
- **Nothing in `zedge scripts` is reachable from outside.** No host, command, or published import is served from this directory.
- **It moves with its parent.** A change here is a change to `zedge`, and the parent's limits apply.

## License

MPL-2.0 — see [`LICENSE`](../../LICENSE).

Last verified: 2026-12-09 · page reviewed; no live host claimed by this page.