# Ken: the offline corpus-first model

Parent: [Zedge](../README.md) · Source of truth:
[gnosis-ken](../../gnosis/gnosis-ken/README.md) ·
Plan: [KEN.md](../../gnosis/moonshine/docs/KEN.md)

Zedge's shipped default model is **`ken`**. It is the host side of the Ken
loop: a question is answered from the verified corpus (wiki titles, Lean
modules and their carriers, code witnesses, arithmetic) **before any model
runs**, and a question it cannot settle becomes a named confession that
escalates to the model ladder.

This is the `escalate-off` posture from KEN.md: inference stays in reserve. The
Ken tier is offline by construction — it links no network client and its
process runs against the local corpus root.

## Models

| id | behavior |
| --- | --- |
| `ken` (default) | Answer from the corpus when it can; otherwise escalate down the ladder. |
| `ken-strict` | Never escalate. A confession is the answer, so the turn is a measurement. |
| `ken-local` | Alias of `ken`. |

`ZEDGE_KEN=0` (or `false`/`off`) disables the tier without a code change.
`KEN_BIN` overrides the binary, `KEN_ROOT` the corpus root. By default the
bridge finds `.bin/ken` and the monorepo root by walking up from the companion.

If the binary or corpus is missing, the tier records an error and the request
falls through to the existing ladder unchanged. A missing Ken is never a broken
editor.

## The tier

`infer()` attempts Ken first (tier `-2`), before the Skymesh cache, Cloud Run,
Forkjoin, and Moonshine lanes. The gate is deliberately narrow:

- one non-system `user` turn (a follow-up needs a passage Ken was not given);
- at most 400 characters, no code fence;
- question-shaped: a question word, a trailing `?`, or an explicit lookup
  ("where is", "find", "locate", "search for");
- not a task instruction ("implement", "refactor", "fix", "run", …).

Everything outside that gate goes straight to the model ladder. The rules are
conservative on purpose: a false skip costs one model call; a false hit answers
a coding request from the wiki.

### Verdicts and headers

Every Ken response carries `X-Zedge-Tier: ken` and one of:

| header | meaning |
| --- | --- |
| `X-Zedge-Ken: speak` | Answered from the corpus. `X-Zedge-Ken-Source` names the chamber. |
| `X-Zedge-Ken: confess` | Strict lane: the abstain/decline is the answer, with its horizon. |
| `X-Zedge-Ken: tool_call` | Ken asked the host for one read-only observation. |
| `X-Zedge-Ken: escalated` | Default lane: Ken confessed, the ladder answered. |

`X-Zedge-Ken-Bules` is the canal toll (the measured cost of the chambers that
missed), and `X-Zedge-Ken-Cache` is `hit`/`miss` for the thought cache.

A confession is rendered honestly:
`That's beyond my ken (<reason>).` followed by `Horizon: <what was searched>`. It is
never rewritten into a plausible answer.

## The tool door

Ken is tooling-capable in a stricter sense than a chat model. It emits an
OpenAI `tool_calls` response only when **all** of these hold:

1. the host declared a tool on one of five read-only axes — `read`, `search`,
   `lean`, `arith`, `status`;
2. the question names exactly one axis (two readings are an ambiguity, and an
   ambiguous call is a wrong call waiting to happen);
3. every argument value is a **verbatim span of the question** (the call
   carries a `witness` — the exact substring it was copied from);
4. the tool is not a mutation. Names/descriptions containing `write`, `edit`,
   `delete`, `apply`, `replace`, `exec`, `run`, `deploy`, `commit`, `push`,
   `reset`, `install`, `create`, or `update` are refused regardless of axis.

The contract is `ken.toolcall.v1`:

```json
{"schema":"ken.toolcall.v1","query":"where is gate_error_decreases?",
 "verdict":"call","tool":"search_code","axis":"search",
 "arguments":{"query":"gate_error_decreases"},"witness":"gate_error_decreases"}
```

A refusal is named, not silent:

```json
{"schema":"ken.toolcall.v1","verdict":"decline","reason":"no unambiguous capability named"}
```

There is **no write, delete, execute, or network axis**. Ken selects and
parameterizes an observation; the host executes it. In the zedge tier, a
declined plan falls through to the corpus answer, and a corpus confession
escalates to the model ladder, so tools and answers share one honest order.

The model advertises `capabilities.tools: true` in the Zed catalog. The planner
itself lives in `gnosis-ken/src/toolcall.rs`; the CLI/serve surface is
`ken --tools <manifest|json> --tool-call <question>`, and `ken --serve` accepts
one JSON request per line (`{"q","tools","mode"}`) so a companion can hold one
resident process for a whole session.

## Operating it

```bash
# Build/install the binary the tier spawns.
a0 run gnosis-ken:install:bin

# Rust tests (codec, planner, gate).
a0 run gnosis-ken:test

# Measured tool-door receipt (one JSONL line per case; exits 1 on any wrong).
a0 run gnosis-ken:bench:tools

# Companion tests and typecheck.
node open-source/zedge/scripts/run-companion-tests.mjs \
  open-source/zedge/companion/src/__tests__/ken-tier.test.ts
a0 run edge-ai:typecheck
```

## Measured

Dates and host: 2026-11-30, macOS arm64, shared monorepo checkout under
`a0 weather: critical` (disk 1.2 GiB, load/core 0.79). Numbers are observations
of that host, not a capability claim.

- **Tool door:** 17/17 cases admitted, **0 wrong calls**, 260–610 ms/case across two runs,
  where each case pays a fresh process start (the spread is host load, not the
  planner). Receipt:
  `gnosis-ken/receipts/toolcall-v1.jsonl`. The cases cover read, search, lean,
  status and the refusals (mutating tool, filename search, two axes, task,
  `sorry`).
- **Resident answer path:** 40 mixed requests through one `ken --serve` process
  in 1.87 s = **47 ms/request**, with repeats served from the thought cache.
- **Companion tier:** `ken-tier.test.ts` exercises speak, strict confession,
  tool call, and SSE streaming end to end (~1.1 s for the file, including the
  one-time resident start).

### Moonshine-first deterministic oracle

For shaped turns the bridge now tries Moonshine's oracle-only chain in a
one-shot child **before** the resident Ken/Lean path. It answers arithmetic,
combinatorics (`c(11,2)`, `11 choose 2`), units, facts and wiki topics without
loading the Lean index, then falls through to Ken when it misses. Wiki inputs
`wiki/<slug>`, `/wiki <slug>`, `wiki:<slug>`, `slug:<slug>` and bare slug-like
tokens are admitted; the bridge normalizes the slash/space forms to
`wiki:<slug>` because Moonshine treats `wiki/<slug>` as a script path. This
fast path also runs before the tool-loop orchestrator, so Agent Panel requests
carrying 61 tool definitions still get the deterministic answer.

## Windows notes

- The bridge looks for `.bin/ken.exe` (then `.bin/ken`) and passes the matching
  `.bin/moonshine.exe` to `ken --serve` explicitly; Ken's POSIX default path has
  no extension.
- Build the CLI with `cargo build --release --no-default-features --bin ken` if
  the optional `native-mind`/gnexec feature is unavailable in the checkout.
  The bridge sets `KEN_MIND=off` on Windows and prewarms the resident at
  companion startup so the first question does not pay the corpus load.
- Create `%USERPROFILE%\.moonshine.knot` (valid JSON with `identity.did` and
  `identity.secret`) before relying on `moonshine -c` from the monorepo root:
  otherwise Moonshine's config search reads the monorepo's `aeon.toml` first
  and fails to parse it as its own config.
- Math-shaped turns (`1+1=`, `n+4=27`, `what is 12 * 12?`) are admitted to Ken
  and, because they are arithmetic, skip the tool-call planner. The server
  tries Ken directly before the tool-loop orchestrator, so an Agent Panel
  request carrying 60+ tool definitions still returns the deterministic answer.

## Honest boundaries

- Ken answers what the corpus holds. It is not a general chat or coding model;
  that is why the default escalates instead of pretending.
- The question-shape gate is a heuristic. It is measured only by the tests and
  the K0 work in KEN.md, not by a live traffic study.
- Tool selection is deterministic and conservative. It will decline many
  requests a model would attempt; a decline is cheap, a wrong call is not.
- Ken's corpus root and binary are checkout-local. A packaged companion must
  ship them, or the tier degrades to the ladder.
