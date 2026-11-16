/**
 * Moonshine container lifecycle for the Zedge companion sidecar.
 *
 * Companion HTTP/MCP may autospawn. Fat-station + the OpenAI-compat shim
 * must not: they start only after explicit demand (first infer, `zedge-model
 * use`, or doctor/repair). The watchdog repairs a demanded runtime; it does
 * not birth one on companion boot.
 *
 * The preferred local path uses the repo-built fat-station binary and the
 * TypeScript OpenAI-compatible shim. Docker compose remains a fallback for
 * containerized environments.
 */

import { execFileSync, spawn } from 'child_process';
import { closeSync, existsSync, mkdirSync, openSync, readSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { basename, join, dirname } from 'path';
import { isCompanionInferenceBusy } from './companion-activity.ts';
import { fileURLToPath } from 'url';
import { readZedModelSelection } from './zed-settings.ts';
import { isExactSkymeshModel } from './model-catalog.ts';
import { isQwenLaneProvisioned } from './qwen-lane-provision.ts';
import { qwen35LocalLaneEligible } from './qwen35-local-memory.ts';
import {
  guardedSubagentCreate,
  guardedSubagentReap,
  isGuardedSubagentEnabled,
  guardedSubagentDisabledReason,
  resolveGuardedSubagentEnv,
  type GuardedSubagentEnv,
} from './monster-resident-client.ts';

const __here = dirname(fileURLToPath(import.meta.url));
// companion/src → companion → zedge → open-source → repo root
const REPO_ROOT = join(__here, '..', '..', '..', '..');
const COMPOSE_FILE =
  process.env.ZEDGE_MOONSHINE_COMPOSE_FILE ??
  join(REPO_ROOT, 'docker-compose.moonshine.yml');
const RKNOT_COMPOSE_FILE =
  process.env.ZEDGE_MOONSHINE_RKNOT_COMPOSE_FILE ??
  join(REPO_ROOT, 'docker-compose.moonshine-rknot.yml');
const DEFAULT_KNOT_PATH = join(
  REPO_ROOT,
  'open-source/bitwise/datasets/llama1b_fixed.knot'
);
// The previously-referenced qwen2.5-0.5b-instruct-q4_k_m.knot exists neither
// locally nor in R2. The only runnable dense Qwen knot is the cached 4.7GB
// coder model the producer's Paris quality gate already verifies. Point the
// Qwen spec at it. Override with ZEDGE_QWEN_CODER_KNOT or ZEDGE_MOONSHINE_KNOT.
// NOTE: this is a CODER model — route to completions/FIM, not chat (chat deflects).
const QWEN_CODER_KNOT_PATH =
  process.env.ZEDGE_QWEN_CODER_KNOT?.trim() ||
  join(homedir(), '.edgework', 'models', 'qwen-coder-7b.knot');
// Layer depth the Paris gate uses for the 7B coder knot (0..28). Setting this
// explicitly avoids the runtime-fingerprint mismatch restart loop.
const QWEN_CODER_DEFAULT_LAYERS = '0..28';
const GEMMA4_DENSE_KNOT_PATH = join(
  REPO_ROOT,
  'open-source/bitwise/datasets/gemma4-31b-it.knot'
);
const GEMMA4_DENSE_KNOT_URL =
  process.env.ZEDGE_GEMMA4_DENSE_KNOT_URL ??
  'https://edge.forkjoin.ai/api/v1/r2/distributed-inference/models/gemma4-31b-it.knot';
const GEMMA4_RKNOT_PATH = join(
  REPO_ROOT,
  'open-source/bitwise/datasets/gemma4-31b-it.k10-b8.rknot'
);
const GEMMA4_TOKENIZER_JSON_PATH = join(
  REPO_ROOT,
  'open-source/bitwise/datasets/gemma4-tokenizer.json'
);
// Qwen2 byte-level BPE vocabs live in ~/.edgework/tokenizers as a Hugging Face
// tokenizer.json. fat-station's `Qwen2BpeEncoder::from_path` and
// openai-server's `resolveQwenTokenizerPath` both dispatch on the extension, so
// a `.json` is accepted wherever a tokenizer GGUF is. Prefer the local file —
// that is what keeps the "offline" fallback actually offline.
//
// Per-model first: DeepSeek-R1-Distill reuses the Qwen2.5 *shape* but swaps the
// reserved ids for its own tokens (`<think>`/`</think>` at 151648/151649,
// `qwen2_bpe.rs`), so the generic Qwen2.5 vocab must not answer for it.
const QWEN_TOKENIZER_CANDIDATES = [
  join(homedir(), '.edgework', 'tokenizers', 'qwen2.5', 'tokenizer.json'),
  join(homedir(), '.edgework', 'models', 'qwen-tokenizer.gguf'),
  join(homedir(), '.edgework', 'models', 'Qwen2.5-0.5B-Instruct-Q4_K_M.gguf'),
];
function qwenTokenizerPathForKnot(knotPath: string): string | null {
  const knotBaseName = basename(knotPath, '.knot');
  const modelSpecific = join(
    homedir(),
    '.edgework',
    'tokenizers',
    knotBaseName,
    'tokenizer.json'
  );
  if (existsSync(modelSpecific)) return modelSpecific;
  for (const candidate of QWEN_TOKENIZER_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}
const DEFAULT_MOONSHINE_MODEL = 'gnosis-local';
/**
 * Cached locally and used whenever the Zed selection needs R2. DeepSeek-R1
 * Distill-1.5B is a Qwen2-arch knot, so the on-disk Qwen2 tokenizer applies.
 */
export const DEFAULT_OFFLINE_MOONSHINE_MODEL = 'deepseek-r1-1.5b';
/** Models that advertise on R2 but need a non-default fat-station pipeline. */
const MOONSHINE_STARTUP_BLOCKLIST = new Set([
  'phi-3.5-mini', // requires Phi3Pipeline; NativeLlama panics on arch=phi3
]);
const QWEN_CODER_MOONSHINE_MODEL = 'qwen-coder-7b';
const GEMMA4_MOONSHINE_MODEL = 'gemma4-31b-it';
const LOKI_EROTICA_MOONSHINE_MODEL = 'loki-erotica-8b';
const FAT_STATION_URL =
  process.env.ZEDGE_FAT_STATION_URL ?? 'http://127.0.0.1:8000';
const FAT_STATION_BIN =
  process.env.ZEDGE_FAT_STATION_BIN ??
  [
    // Prefer full fat-station when present — it always exposes /decode-next.
    join(
      REPO_ROOT,
      'open-source/gnosis/distributed-inference/target/release/fat-station'
    ),
    join(
      REPO_ROOT,
      'open-source/gnosis/distributed-inference/target/debug/fat-station'
    ),
    join(
      REPO_ROOT,
      'open-source/gnosis/distributed-inference/target/release/fat-station-memo'
    ),
    join(
      REPO_ROOT,
      'open-source/gnosis/distributed-inference/target/debug/fat-station-memo'
    ),
  ].find((candidate) => existsSync(candidate));
const OPENAI_COMPAT_ENTRY = join(
  REPO_ROOT,
  'open-source/gnosis/distributed-inference-host/src/bin/openai-server.ts'
);
const OPENAI_COMPAT_CWD = join(
  REPO_ROOT,
  'open-source/gnosis/distributed-inference-host'
);
const TSX_CLI =
  process.env.ZEDGE_TSX_CLI ??
  [
    join(
      REPO_ROOT,
      'node_modules/.pnpm/tsx@4.21.0/node_modules/tsx/dist/cli.mjs'
    ),
    join(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs'),
  ].find((candidate) => existsSync(candidate));

const MOONSHINE_URL =
  process.env.ZEDGE_MOONSHINE_URL ?? 'http://127.0.0.1:8080';
const DOCKER_COMPOSE_BUILD_ENABLED =
  process.env.ZEDGE_MOONSHINE_DOCKER_BUILD === '1' ||
  process.env.ZEDGE_MOONSHINE_DOCKER_BUILD === 'true';
const GNOSIS_NUM_THREADS =
  process.env.ZEDGE_GNOSIS_NUM_THREADS ?? process.env.GNOSIS_NUM_THREADS ?? '8';
// Shim-side long-prompt cap. The host defaults MOONSHINE_MAX_PROMPT_TOKENS to
// its 512-token prefill-window size, so an editor/agent turn (thousands of
// tokens of file context) is refused with `context_length_exceeded` before the
// station ever sees it. The documented default is 8192, and the shim clamps to
// the station's own max_seq_len, so this is safe for smaller-context knots.
const MOONSHINE_MAX_PROMPT_TOKENS = (() => {
  const configured = process.env.ZEDGE_MOONSHINE_MAX_PROMPT_TOKENS?.trim();
  const parsed = configured ? positiveInteger(configured) : null;
  return String(parsed ?? 8192);
})();
const FAT_STATION_EMBED_PROBE_MAX_MS = Number(
  process.env.ZEDGE_FAT_STATION_EMBED_PROBE_MAX_MS ?? 8_000
);
/** Force embed probe on or off. When unset, probe runs only while inference is idle. */
function fatStationEmbedProbeForced(): boolean | null {
  const raw = process.env.ZEDGE_FAT_STATION_EMBED_PROBE?.trim().toLowerCase();
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  return null;
}

/** Detect fat-station mutex deadlocks (/health alone stays green). Skip during active chat. */
function shouldRunFatStationEmbedProbe(): boolean {
  const forced = fatStationEmbedProbeForced();
  if (forced !== null) return forced;
  return !moonshineInferenceBusy();
}
const GNOSIS_FFN_LEAKAGE_MODE =
  process.env.ZEDGE_GNOSIS_FFN_LEAKAGE_MODE ??
  process.env.GNOSIS_FFN_LEAKAGE_MODE;
const GNOSIS_FFN_GUARD_RMS_DELTA3_THRESHOLD =
  process.env.ZEDGE_GNOSIS_FFN_GUARD_RMS_DELTA3_THRESHOLD ??
  process.env.GNOSIS_FFN_GUARD_RMS_DELTA3_THRESHOLD;
const GNOSIS_FFN_GUARD_MIN_LOGIT_MARGIN =
  process.env.ZEDGE_GNOSIS_FFN_GUARD_MIN_LOGIT_MARGIN ??
  process.env.GNOSIS_FFN_GUARD_MIN_LOGIT_MARGIN;
const GNOSIS_FFN_GUARD_HIGH_CONFIDENCE_LOGIT_MARGIN =
  process.env.ZEDGE_GNOSIS_FFN_GUARD_HIGH_CONFIDENCE_LOGIT_MARGIN ??
  process.env.GNOSIS_FFN_GUARD_HIGH_CONFIDENCE_LOGIT_MARGIN;
const GNOSIS_FFN_GUARD_ADMIT_WEATHER_CELLS =
  process.env.ZEDGE_GNOSIS_FFN_GUARD_ADMIT_WEATHER_CELLS ??
  process.env.GNOSIS_FFN_GUARD_ADMIT_WEATHER_CELLS;
const GNOSIS_RKNOT_DECODE_CACHE_BYTES =
  process.env.ZEDGE_GNOSIS_RKNOT_DECODE_CACHE_BYTES ??
  process.env.GNOSIS_RKNOT_DECODE_CACHE_BYTES ??
  '0';
const HEALTH_POLL_MS = 2_000;
const HEALTH_TIMEOUT_MS = Number(
  process.env.ZEDGE_MOONSHINE_HEALTH_TIMEOUT_MS ?? 300_000
);
const WATCHDOG_INTERVAL_MS = Number(
  process.env.ZEDGE_MOONSHINE_WATCHDOG_INTERVAL_MS ?? 15_000
);
const DEFAULT_KNOT_LAYER_COUNT = 22;

type KnotMetadata = Record<string, unknown>;

let watchdogInterval: ReturnType<typeof setInterval> | null = null;
let watchdogRepair: Promise<void> | null = null;
let ensureMoonshineInFlight: Promise<void> | null = null;
let watchdogConsecutiveFailures = 0;
/** Set by ensureMoonshineRunning. Companion boot must leave this false. */
let moonshineDemandArmed = false;

export type MoonshineWatchdogAction = 'idle' | 'busy' | 'ready' | 'repair';

/**
 * Fat-station launch policy. Companion boot arms nothing; only an explicit
 * ensure (infer / model-use / doctor) may ask the watchdog to repair.
 */
export function moonshineWatchdogShouldRepair(input: {
  demandArmed: boolean;
  inferenceBusy: boolean;
  runtimeReady: boolean;
}): MoonshineWatchdogAction {
  if (!input.demandArmed) return 'idle';
  if (input.inferenceBusy) return 'busy';
  if (input.runtimeReady) return 'ready';
  return 'repair';
}

export function isMoonshineDemandArmed(): boolean {
  return moonshineDemandArmed;
}

export function armMoonshineDemand(): void {
  moonshineDemandArmed = true;
}

/** Test-only: companion boot must leave demand disarmed. */
export function resetMoonshineDemandForTests(): void {
  moonshineDemandArmed = false;
}
let dockerDaemonAvailable: boolean | null = null;
let dockerDaemonProbeAt = 0;
let dockerDaemonWarned = false;
const DOCKER_DAEMON_PROBE_TTL_MS = 60_000;

interface MoonshineStartupConfig {
  knotPath: string;
  rknotPath?: string;
  knotMetadata: KnotMetadata | null;
  modelName: string;
  layerRange: string;
  tokenizerGgufPath?: string;
  tokenizerGgufUrl?: string;
  tokenizerJsonPath?: string;
}

interface LocalMoonshineModelSpec {
  modelName: string;
  knotPath: string;
  denseFallbackUrl?: string;
  rknotPath?: string;
  rknotCandidates?: string[];
  tokenizerGgufPath?: string;
  tokenizerGgufUrl?: string;
  tokenizerJsonPath?: string;
  defaultLayers?: string;
}

// Base for dense .knot files on R2 (served by fat-station / the worker via HTTP
// Range). New mesh knots follow the regular key models/<id>.knot, so a single
// helper wires them: local cache path if present, else stream the R2 fallback.
// Layers are intentionally NOT pinned -- resolveMoonshineLayerRange reads the
// count from the knot metadata (0..<metadataLayerCount>), so each arch self-sizes.
// The PUBLIC front door is the repo-station (open-source/x-gnosis/repo-station),
// served at edge.forkjoin.ai; it redirects a knot path to the r2 CDN with the
// path intact. www-edgework-app.edgework.ai is INTERNAL and its redirect is
// mangled (it drops a character: .../models/x.knot -> .../odels/x.knot -> 404),
// so it must never be a client-side default. Measured 2026-11-15.
const R2_DENSE_KNOT_BASE =
  process.env.ZEDGE_R2_KNOT_BASE?.trim() ??
  'https://edge.forkjoin.ai/api/v1/r2/distributed-inference/models';
function meshKnotSpec(id: string): LocalMoonshineModelSpec {
  return {
    modelName: id,
    knotPath: join(homedir(), '.edgework', 'models', `${id}.knot`),
    denseFallbackUrl: `${R2_DENSE_KNOT_BASE}/${id}.knot`,
  };
}

function normalizeMoonshineModelId(modelId: string): string {
  const trimmed = modelId.trim();
  return trimmed;
}

const LOCAL_MOONSHINE_MODELS: Record<string, LocalMoonshineModelSpec> = {
  [DEFAULT_MOONSHINE_MODEL]: {
    modelName: DEFAULT_MOONSHINE_MODEL,
    knotPath: DEFAULT_KNOT_PATH,
  },
  [QWEN_CODER_MOONSHINE_MODEL]: {
    modelName: QWEN_CODER_MOONSHINE_MODEL,
    knotPath: QWEN_CODER_KNOT_PATH,
    // Coder knot is 0..28 deep; pin it so the runtime fingerprint matches.
    defaultLayers: QWEN_CODER_DEFAULT_LAYERS,
  },
  [GEMMA4_MOONSHINE_MODEL]: {
    modelName: GEMMA4_MOONSHINE_MODEL,
    knotPath: GEMMA4_DENSE_KNOT_PATH,
    denseFallbackUrl: GEMMA4_DENSE_KNOT_URL,
    rknotPath: GEMMA4_RKNOT_PATH,
    tokenizerJsonPath: GEMMA4_TOKENIZER_JSON_PATH,
    // Interactive sidecar default: full 0..60 currently exceeds the runtime
    // fetch ceiling on local RKNOT probes. Opt into full depth with
    // ZEDGE_MOONSHINE_LAYER_RANGE=0..60 for profiling and quality runs.
    defaultLayers: '0..1',
  },
  // New mesh knots (dense, on R2; layers auto-detected from knot metadata).
  'smollm2-360m': meshKnotSpec('smollm2-360m'),
  // UN-WIRED 2026-05-24: the R2 gemma3-1b-it.knot is BROKEN — gate gives
  // 262144/262144 NaN logits (config 26L/1152h; all-NaN = pre-Q8-fix 36-byte
  // encode). NOT a pipeline bug (gemma3-4b passes the same Gemma4Pipeline).
  // Re-encode with the fixed encoder (cloudbuild has an encode-gemma3-1b step),
  // re-gate (gemma tokens 2,818,5279,529,7001,563 -> 9079), then re-wire.
  // 'gemma3-1b-it': meshKnotSpec('gemma3-1b-it'),
  // ADMITTED (monster-guard PASS, Paris 12095 rank0) after re-knot fixed
  // rope_theta 1e6→10000. qwen2->NativeLlama.
  'deepseek-r1-1.5b': meshKnotSpec('deepseek-r1-1.5b'),
  // Fast local default: ~392 MB knot + GGUF tokenizer in ~/.edgework/models/.
  'qwen2.5-0.5b-instruct': {
    modelName: 'qwen2.5-0.5b-instruct',
    knotPath: join(
      homedir(),
      '.edgework',
      'models',
      'qwen2.5-0.5b-instruct.knot'
    ),
    tokenizerGgufPath: join(
      homedir(),
      '.edgework',
      'models',
      'Qwen2.5-0.5B-Instruct-Q4_K_M.gguf'
    ),
  },
  'phi-3.5-mini': meshKnotSpec('phi-3.5-mini'),
  // ADMITTED (Paris 7785 rank0) after the SSM fix chain (Q8 loader, a_log F32,
  // A-disc, conv1d reorder, tied-lm_head fallback). mamba -> MambaPipeline.
  'mamba-2.8b': meshKnotSpec('mamba-2.8b'),
  // Landed + config-QA'd (4.4 GB, qwen2/NativeLlama, 28 layers / 3584 hidden).
  'qwen2.5-7b': meshKnotSpec('qwen2.5-7b'),
  // ADMITTED (monster-guard PASS, Paris 6233 rank0) after bowl_q_filter fix.
  // 34-byte Q8_0, mistral = qwen2 arch / NativeLlama (32 layers / 4096 hidden).
  // Prefer Cloud Run monofat when Zedge cloudrun tier is enabled (~189 tok/s).
  'mistral-7b': meshKnotSpec('mistral-7b'),
  // Codestral 22B — local knot when present; production path is Cloud Run
  // monofat peer race (see companion/src/coordinator-urls.ts).
  'codestral-22b': meshKnotSpec('codestral-22b'),
  'gemma4-12b-it': meshKnotSpec('gemma4-12b-it'),
  // ADMITTED (monster-guard PASS, Paris 12366 rank0) after rope_theta re-encode
  // (500000) + bowl_q_filter fix. arch=llama / NativeLlama (28L / 3072h).
  'llama-3.2-3b': meshKnotSpec('llama-3.2-3b'),
  // Adult-content research model. Hidden unless ZEDGE_MODELS explicitly names
  // it; when the local KNOT is absent, stream the published R2 artifact.
  [LOKI_EROTICA_MOONSHINE_MODEL]: {
    modelName: LOKI_EROTICA_MOONSHINE_MODEL,
    knotPath: join(homedir(), '.edgework', 'models', 'loki-erotica-8b.knot'),
    denseFallbackUrl: `${R2_DENSE_KNOT_BASE}/loki-erotica-8b.knot`,
    tokenizerGgufPath: join(
      homedir(),
      '.edgework',
      'models',
      'Loki-v2.75b-8b-EROTICA-1024k.i1-Q4_K_M.gguf'
    ),
  },
  // ADMITTED (monster-guard PASS, Paris 12095 rank0) after the amplituhedron
  // hotpath fix. qwen3 dense / NativeLlama + per-head q/k-norm (36L / 2560h).
  'qwen3-4b': meshKnotSpec('qwen3-4b'),
  // ADMITTED (monster-guard PASS, Paris 12095 rank0) after amplituhedron fix.
  'qwen3-8b': meshKnotSpec('qwen3-8b'),
  // Qwen3.5 4B dense-hybrid (Gated-DeltaNet + full-attn). Same fat-station
  // Qwen35Moe pipeline as the browser Aether lane; tokenizer is downloaded
  // by the station from R2 on boot.
  'qwen35-4b-uncensored': {
    modelName: 'qwen35-4b-uncensored',
    knotPath: join(
      homedir(),
      '.edgework',
      'models',
      'qwen35-4b-uncensored-q4km.knot'
    ),
    // The public front door (repo-station at edge.forkjoin.ai), not an internal
    // workers.dev host: the internal host is not a client-facing origin.
    denseFallbackUrl:
      'https://edge.forkjoin.ai/api/v1/r2/distributed-inference/models/qwen35-4b-uncensored-q4km.knot',
    tokenizerGgufUrl:
      'https://edge.forkjoin.ai/api/v1/r2/distributed-inference/models/qwen35-4b-uncensored-tokenizer.gguf',
    // HTTP knots have no local metadata, so the 22-layer default would slice
    // the model. qwen35-4b is 32 layers.
    defaultLayers: '0..32',
  },
  // ADMITTED (Paris 6671 rank0) after d_inner-from-weights + weightless B/C/dt
  // RMSNorms (FalconMamba is Mamba-1 + those norms). falcon-mamba->MambaPipeline.
  'falcon-mamba-7b': meshKnotSpec('falcon-mamba-7b'),
  // ADMITTED 2026-05-24 (Paris 9079 rank0, logit 21.25 == HF; monster-guard PASS
  // w/ reject 506). Root cause was SWAPPED gemma3 sandwich norms: the knot's
  // ffn_norm IS HF post_attention_layernorm and post_attention_norm IS HF
  // pre_feedforward_layernorm (llama.cpp gemma GGUF naming) — model_gemma4.rs
  // fetched them backwards. gemma3 -> Gemma4Pipeline.
  'gemma3-4b-it': meshKnotSpec('gemma3-4b-it'),
  // ── Exotic (non-transformer) knots — runtime arches are wired (rwkv7 ->
  //    model_rwkv7.rs, jamba -> model_hybrid.rs) and the encode-ssm-models.py
  //    converter round-trip is audited GREEN (tensor names + arch + config all
  //    match). Pending cloud build + R2 upload (currently 404); uncomment each
  //    the moment its <id>.knot returns 200 on R2. Build cmds:
  //      encode-ssm-models.py --model RWKV/RWKV7-Goose-World3-2.9B-HF \
  //        --output rknots/rwkv7-2.9b.knot
  //      encode-ssm-models.py --model ai21labs/AI21-Jamba-1.5-Mini \
  //        --output rknots/jamba-1.5-mini.knot
  //    falcon-h1r-7b is blocked: upstream ships fused QKV; the converter now
  //    refuses it (needs a fused->split q/k/v step) rather than shipping zeroed
  //    attention.
  // ADMITTED 2026-05-24 (Paris 37138 rank0, nan=0; R2 200). rwkv7->RWKV7Pipeline.
  'rwkv7-2.9b': meshKnotSpec('rwkv7-2.9b'),
  // ADMITTED 2026-05-24 (vision-language). Re-encode (9da8efe5, 4.32GB) carries the
  // Qwen2.5-VL vision tower; ViT (model_qwen2vl_vit.rs) -> visual tokens -> NativeLlama.
  // Real face-image caption passed the looser coherence gate. Image input via the
  // fat-station /vision-embed + /vision-chat routes.
  'qwen2.5-vl-3b': meshKnotSpec('qwen2.5-vl-3b'),
  // 'jamba-1.5-mini': meshKnotSpec('jamba-1.5-mini'),  // MESH-GATE PENDING (54GB)
};

interface MoonshineProbeResult {
  healthy: boolean;
  matches: boolean;
  modelMatches: boolean;
  runtimeMatches: boolean;
  models: string[];
  health?: RuntimeFingerprint;
  mismatchReason?: string;
}

interface RuntimeFingerprint {
  hiddenDim?: number;
  vocabSize?: number;
  layers?: string;
}

interface FatStationProbeResult extends RuntimeFingerprint {
  healthy: boolean;
  matches: boolean;
  status?: string;
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isHttpUrl(value: string): boolean {
  return value.startsWith('http://') || value.startsWith('https://');
}

function sourceExists(value: string): boolean {
  return isHttpUrl(value) || existsSync(value);
}

function isExplicitGemma4Selection(): boolean {
  return (
    process.env.ZEDGE_MOONSHINE_MODEL?.trim() === GEMMA4_MOONSHINE_MODEL ||
    !!process.env.ZEDGE_MOONSHINE_RKNOT?.trim()
  );
}

function canUseModelSpec(spec: LocalMoonshineModelSpec): boolean {
  if (MOONSHINE_STARTUP_BLOCKLIST.has(spec.modelName)) {
    return false;
  }
  if (spec.modelName === GEMMA4_MOONSHINE_MODEL) {
    return (
      isExplicitGemma4Selection() ||
      resolveMoonshineRknotPath(spec) !== undefined
    );
  }
  return sourceExists(resolveDenseSource(spec));
}

function readKnotMetadata(knotPath: string): KnotMetadata | null {
  if (isHttpUrl(knotPath)) return null;

  let fd: number | undefined;
  try {
    fd = openSync(knotPath, 'r');
    const header = Buffer.alloc(10);
    const headerBytes = readSync(fd, header, 0, header.length, 0);
    if (headerBytes < header.length) return null;
    if (header.subarray(0, 4).toString('utf8') !== 'KNOT') return null;

    const metadataLength = header.readUInt32LE(6);
    if (metadataLength <= 0 || metadataLength > 4 * 1024 * 1024) {
      return null;
    }

    const metadataBuffer = Buffer.alloc(metadataLength);
    const metadataBytes = readSync(fd, metadataBuffer, 0, metadataLength, 10);
    if (metadataBytes < metadataLength) return null;

    const parsed = JSON.parse(metadataBuffer.toString('utf8')) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch (error: unknown) {
    console.warn(
      `[moonshine] could not read knot metadata: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return null;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

function positiveInteger(value: unknown): number | null {
  const numberValue =
    typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (!Number.isInteger(numberValue) || numberValue <= 0) return null;
  return numberValue;
}

/** Knots whose vocab is the Qwen2 byte-level BPE (incl. DeepSeek-R1-Distill). */
function isQwenFamilyKnotPath(knotPath: string): boolean {
  const base = basename(knotPath).toLowerCase();
  return base.startsWith('qwen') || base.startsWith('deepseek-r1');
}

/**
 * Warn once per key. `resolveStartupConfig()` runs on every ensure/doctor/status
 * call, so an unconditional `console.warn` repeats the same line per request.
 */
const startupWarningsEmitted = new Set<string>();
function warnStartupOnce(key: string, message: string): void {
  if (startupWarningsEmitted.has(key)) return;
  startupWarningsEmitted.add(key);
  console.warn(message);
}

function resolveZedLocalModelSpec(): LocalMoonshineModelSpec | null {
  const selection = readZedModelSelection();
  if (!selection) {
    const defaultSpec = LOCAL_MOONSHINE_MODELS[GEMMA4_MOONSHINE_MODEL];
    return defaultSpec && canUseModelSpec(defaultSpec) ? defaultSpec : null;
  }

  const candidates = [
    selection.defaultModel,
    ...selection.availableModels,
  ].filter((modelId): modelId is string => typeof modelId === 'string');

  let remoteCandidate: LocalMoonshineModelSpec | null = null;
  for (const rawModelId of candidates) {
    const modelId = normalizeMoonshineModelId(rawModelId);
    const spec = LOCAL_MOONSHINE_MODELS[modelId];
    if (!spec || !canUseModelSpec(spec)) {
      continue;
    }
    // Offline-first: a locally cached knot beats an R2-streamed one even when
    // the remote candidate sits earlier in Zed's catalog, so the common case
    // never reaches for the network.
    if (localKnotAvailable(spec)) {
      return spec;
    }
    remoteCandidate ??= spec;
  }

  return remoteCandidate;
}

function localKnotAvailable(spec: LocalMoonshineModelSpec): boolean {
  if (spec.knotPath && existsSync(spec.knotPath)) {
    return true;
  }
  if (spec.rknotPath && existsSync(spec.rknotPath)) {
    return true;
  }
  return false;
}

function denseSourceRequiresNetwork(spec?: LocalMoonshineModelSpec): boolean {
  return isHttpUrl(resolveDenseSource(spec));
}

/** Launch-agent `ZEDGE_MOONSHINE_MODEL` wins over Zed settings for knot selection. */
function resolveStartupModelSpec(): LocalMoonshineModelSpec | null {
  const configuredModelEnv = process.env.ZEDGE_MOONSHINE_MODEL?.trim();
  const configuredModel = configuredModelEnv
    ? normalizeMoonshineModelId(configuredModelEnv)
    : undefined;
  if (configuredModel) {
    const envSpec = LOCAL_MOONSHINE_MODELS[configuredModel];
    if (envSpec && canUseModelSpec(envSpec)) {
      if (envSpec.modelName === 'qwen35-4b-uncensored' && !qwen35LocalLaneEligible()) {
        warnStartupOnce(
          'qwen35-low-memory',
          '[moonshine] local qwen35 needs at least 12 GiB RAM; falling back'
        );
        return null;
      }
      return envSpec;
    }
    // SSM CF skymesh (rwkv7-mini) is not a local knot. Do not fall through
    // to Zed/mistral and birth a fat-station for someone else's default.
    if (!envSpec || isExactSkymeshModel(configuredModel)) {
      return null;
    }
    warnStartupOnce(
      `configured-unrunnable:${configuredModel}`,
      `[moonshine] ZEDGE_MOONSHINE_MODEL=${configuredModel} is not runnable locally ` +
        `(missing knot or blocklisted); falling back to Zed settings`
    );
  }

  const zedSpec = resolveZedLocalModelSpec();
  if (
    zedSpec &&
    (!denseSourceRequiresNetwork(zedSpec) || localKnotAvailable(zedSpec))
  ) {
    return zedSpec;
  }

  const offlineSpec = LOCAL_MOONSHINE_MODELS[DEFAULT_OFFLINE_MOONSHINE_MODEL];
  const offlineUsable = !!offlineSpec && localKnotAvailable(offlineSpec);

  // Only announce a fallback that will actually be taken. The old form logged
  // "trying offline fallback X" and then returned the R2 spec when X was not
  // cached, so the log named a model the runtime never touched.
  if (zedSpec && denseSourceRequiresNetwork(zedSpec)) {
    warnStartupOnce(
      `remote-selection:${zedSpec.modelName}`,
      offlineUsable
        ? `[moonshine] Zed-selected ${zedSpec.modelName} requires R2/network; ` +
            `using cached offline fallback ${DEFAULT_OFFLINE_MOONSHINE_MODEL}`
        : `[moonshine] Zed-selected ${zedSpec.modelName} requires R2/network and ` +
            `offline fallback ${DEFAULT_OFFLINE_MOONSHINE_MODEL} is not cached; ` +
            `streaming ${zedSpec.modelName} from R2`
    );
  }

  if (offlineUsable) {
    return offlineSpec as LocalMoonshineModelSpec;
  }

  return zedSpec;
}

/** Model name the companion will (or did) start Moonshine with. */
export function getResolvedMoonshineStartupModelName(): string {
  return resolveStartupConfig().modelName;
}

function resolveDenseSource(spec?: LocalMoonshineModelSpec): string {
  const configuredPath = process.env.ZEDGE_MOONSHINE_KNOT?.trim();
  if (configuredPath) return configuredPath;
  if (spec?.knotPath && existsSync(spec.knotPath)) return spec.knotPath;
  if (spec?.denseFallbackUrl) return spec.denseFallbackUrl;
  return spec?.knotPath || DEFAULT_KNOT_PATH;
}

function resolveMoonshineModelName(
  metadata: KnotMetadata | null,
  knotPath: string,
  spec?: LocalMoonshineModelSpec
): string {
  const configuredModelEnv = process.env.ZEDGE_MOONSHINE_MODEL?.trim();
  const configuredModel = configuredModelEnv
    ? normalizeMoonshineModelId(configuredModelEnv)
    : undefined;
  if (configuredModel) return configuredModel;
  if (spec) return spec.modelName;

  const metadataName = metadata?.['name'];
  if (
    typeof metadataName === 'string' &&
    metadataName.toLowerCase().includes('qwen')
  ) {
    return metadataName;
  }

  if (knotPath.toLowerCase().includes('qwen')) {
    return QWEN_CODER_MOONSHINE_MODEL;
  }

  return DEFAULT_MOONSHINE_MODEL;
}

function resolveMoonshineLayerRange(
  metadata: KnotMetadata | null,
  defaultRange?: string
): string {
  const configuredRange = process.env.ZEDGE_MOONSHINE_LAYER_RANGE?.trim();
  if (configuredRange) return configuredRange;

  const configuredLayers = process.env.ZEDGE_MOONSHINE_LAYERS?.trim();
  if (configuredLayers) {
    if (/^\d+(?:\.\.|:)\d+$/.test(configuredLayers)) {
      return configuredLayers;
    }

    const layerCount = positiveInteger(configuredLayers);
    if (layerCount) return `0..${layerCount}`;
  }

  const config = metadata?.['config'];
  const metadataLayerCount = isRecord(config)
    ? positiveInteger(config['num_layers'])
    : null;

  return defaultRange ?? `0..${metadataLayerCount ?? DEFAULT_KNOT_LAYER_COUNT}`;
}

function resolveMoonshineRknotPath(
  spec?: LocalMoonshineModelSpec
): string | undefined {
  const configuredPath = process.env.ZEDGE_MOONSHINE_RKNOT?.trim();
  if (configuredPath) return configuredPath;
  if (spec?.rknotPath && existsSync(spec.rknotPath)) {
    return spec.rknotPath;
  }
  for (const candidate of spec?.rknotCandidates ?? []) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function resolveTokenizerGgufPath(
  knotPath: string,
  spec?: LocalMoonshineModelSpec
): string | undefined {
  const configuredPath = process.env.ZEDGE_MOONSHINE_TOKENIZER_GGUF?.trim();
  if (configuredPath) return configuredPath;
  if (spec?.tokenizerGgufPath && existsSync(spec.tokenizerGgufPath)) {
    return spec.tokenizerGgufPath;
  }
  if (spec?.tokenizerGgufUrl) {
    // Let fat-station download the exact tokenizer at boot; never fall back to
    // the shared Qwen2 vocab for a Qwen3.5 knot.
    return undefined;
  }

  const knotBaseName = basename(knotPath, '.knot');
  const adjacentGgufPath = join(
    dirname(knotPath),
    'gguf',
    `${knotBaseName}.gguf`
  );
  if (existsSync(adjacentGgufPath)) return adjacentGgufPath;

  // A spec may declare a tokenizer GGUF that is simply absent on this machine:
  // qwen2.5-0.5b-instruct names Qwen2.5-0.5B-Instruct-Q4_K_M.gguf, which is not
  // in ~/.edgework/models while qwen-tokenizer.gguf sits beside the knot.
  // Returning undefined used to omit TOKENIZER_GGUF_PATH silently, so the
  // runtime fell back to the in-tree smoke tokenizer and answered with a 400
  // from /tokenize, far from this cause. Probe the private candidates below,
  // Qwen-family knots only: a non-Qwen model silently adopting a Qwen vocab is
  // worse than the announced absence.
  if (isQwenFamilyKnotPath(knotPath)) {
    if (!isHttpUrl(knotPath)) {
      const siblingQwenTokenizer = join(
        dirname(knotPath),
        'qwen-tokenizer.gguf'
      );
      if (existsSync(siblingQwenTokenizer)) return siblingQwenTokenizer;
    }
    const qwenTokenizer = qwenTokenizerPathForKnot(knotPath);
    if (qwenTokenizer) return qwenTokenizer;
  }

  warnStartupOnce(
    `tokenizer-absent:${knotPath}`,
    `[moonshine] no tokenizer GGUF resolved for ${knotPath}` +
      (spec?.tokenizerGgufPath
        ? ` (spec declares ${spec.tokenizerGgufPath}, absent on disk)`
        : '') +
      '; TOKENIZER_GGUF_PATH stays unset, so /tokenize uses the in-tree smoke ' +
      'tokenizer and refuses ordinary text. Set ZEDGE_MOONSHINE_TOKENIZER_GGUF ' +
      'or TOKENIZER_GGUF_PATH to a Qwen2 GGUF.'
  );
  return undefined;
}

function resolveTokenizerJsonPath(
  modelName: string,
  spec?: LocalMoonshineModelSpec
): string | undefined {
  const configuredPath = process.env.ZEDGE_MOONSHINE_TOKENIZER_JSON?.trim();
  if (configuredPath) return configuredPath;
  if (spec?.tokenizerJsonPath && existsSync(spec.tokenizerJsonPath)) {
    return spec.tokenizerJsonPath;
  }
  if (
    modelName === GEMMA4_MOONSHINE_MODEL &&
    existsSync(GEMMA4_TOKENIZER_JSON_PATH)
  ) {
    return GEMMA4_TOKENIZER_JSON_PATH;
  }
  return undefined;
}

/**
 * The OpenAI-compatible shim only accepts TOKENIZER_GGUF_PATH; it refuses to
 * fall back to the Llama tokenizer for a Qwen model. Materialize the model's
 * tokenizer URL into ~/.edgework/tokenizers so the shim and fat-station use the
 * exact same file.
 */
async function materializeTokenizerGguf(
  config: MoonshineStartupConfig
): Promise<string | undefined> {
  if (config.tokenizerGgufPath && existsSync(config.tokenizerGgufPath)) {
    return config.tokenizerGgufPath;
  }
  if (!config.tokenizerGgufUrl) return config.tokenizerGgufPath;
  const target = join(
    homedir(),
    '.edgework',
    'tokenizers',
    config.modelName,
    basename(new URL(config.tokenizerGgufUrl).pathname)
  );
  if (existsSync(target)) return target;
  mkdirSync(dirname(target), { recursive: true });
  const resp = await fetch(config.tokenizerGgufUrl, {
    signal: AbortSignal.timeout(120_000),
  });
  if (!resp.ok) {
    throw new Error(
      'tokenizer download failed HTTP ' +
        resp.status +
        ': ' +
        config.tokenizerGgufUrl
    );
  }
  writeFileSync(target, Buffer.from(await resp.arrayBuffer()));
  console.log('[moonshine] tokenizer materialized at ' + target);
  return target;
}

function resolveStartupConfig(): MoonshineStartupConfig {
  const spec = process.env.ZEDGE_MOONSHINE_KNOT?.trim()
    ? undefined
    : resolveStartupModelSpec() ?? undefined;
  const knotPath = resolveDenseSource(spec);
  const rknotPath = resolveMoonshineRknotPath(spec);
  const knotMetadata = readKnotMetadata(knotPath);
  const modelName = resolveMoonshineModelName(knotMetadata, knotPath, spec);
  const layerRange = resolveMoonshineLayerRange(
    knotMetadata,
    spec?.defaultLayers
  );
  const tokenizerGgufPath = resolveTokenizerGgufPath(knotPath, spec);
  const tokenizerJsonPath = resolveTokenizerJsonPath(modelName, spec);
  return {
    knotPath,
    ...(rknotPath ? { rknotPath } : {}),
    knotMetadata,
    modelName,
    layerRange,
    ...(tokenizerGgufPath ? { tokenizerGgufPath } : {}),
    ...(spec?.tokenizerGgufUrl ? { tokenizerGgufUrl: spec.tokenizerGgufUrl } : {}),
    ...(tokenizerJsonPath ? { tokenizerJsonPath } : {}),
  };
}

async function probe(): Promise<boolean> {
  try {
    const resp = await fetch(`${MOONSHINE_URL}/health`, {
      signal: AbortSignal.timeout(2_000),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

function numericField(
  body: Record<string, unknown>,
  key: string
): number | undefined {
  const value = body[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function runtimeMismatchReason(
  actual: RuntimeFingerprint | undefined,
  expected: RuntimeFingerprint
): string | undefined {
  if (!actual) return 'OpenAI shim health did not return a runtime fingerprint';
  if (actual.hiddenDim !== expected.hiddenDim) {
    return `hidden_dim ${actual.hiddenDim ?? 'missing'} != ${
      expected.hiddenDim
    }`;
  }
  if (actual.vocabSize !== expected.vocabSize) {
    return `vocab_size ${actual.vocabSize ?? 'missing'} != ${
      expected.vocabSize
    }`;
  }
  if (
    normalizeLayerRange(String(actual.layers ?? '')) !==
    normalizeLayerRange(String(expected.layers ?? ''))
  ) {
    return `layers ${actual.layers ?? 'missing'} != ${expected.layers}`;
  }
  return undefined;
}

async function probeOpenAiHealth(): Promise<RuntimeFingerprint | undefined> {
  try {
    const resp = await fetch(`${MOONSHINE_URL}/health`, {
      signal: AbortSignal.timeout(2_000),
    });
    if (!resp.ok) return undefined;

    const body = (await resp.json()) as unknown;
    if (!isRecord(body)) return undefined;
    return {
      hiddenDim: numericField(body, 'hidden_dim'),
      vocabSize: numericField(body, 'vocab_size'),
      layers:
        typeof body['layers'] === 'string'
          ? normalizeLayerRange(body['layers'])
          : undefined,
    };
  } catch {
    return undefined;
  }
}

async function probeExpectedModel(
  modelName: string,
  expectedRuntime?: RuntimeFingerprint
): Promise<MoonshineProbeResult> {
  try {
    const [resp, health] = await Promise.all([
      fetch(`${MOONSHINE_URL}/v1/models`, {
        signal: AbortSignal.timeout(2_000),
      }),
      probeOpenAiHealth(),
    ]);
    if (!resp.ok) {
      return {
        healthy: false,
        matches: false,
        modelMatches: false,
        runtimeMatches: false,
        models: [],
        health,
      };
    }

    const body = (await resp.json()) as unknown;
    const models =
      isRecord(body) && Array.isArray(body['data'])
        ? body['data']
            .map((entry) =>
              isRecord(entry) && typeof entry['id'] === 'string'
                ? entry['id']
                : null
            )
            .filter((entry): entry is string => entry !== null)
        : [];
    const modelMatches = models.includes(modelName);
    const mismatchReason = expectedRuntime
      ? runtimeMismatchReason(health, expectedRuntime)
      : undefined;
    const runtimeMatches = !mismatchReason;

    return {
      healthy: true,
      matches: modelMatches && runtimeMatches,
      modelMatches,
      runtimeMatches,
      models,
      health,
      ...(mismatchReason ? { mismatchReason } : {}),
    };
  } catch {
    return {
      healthy: false,
      matches: false,
      modelMatches: false,
      runtimeMatches: false,
      models: [],
    };
  }
}

async function waitReadyForModel(
  modelName: string,
  expectedRuntime?: RuntimeFingerprint,
  timeoutMs = HEALTH_TIMEOUT_MS
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await probeExpectedModel(modelName, expectedRuntime);
    if (result.healthy && result.matches) return true;
    await new Promise((r) => setTimeout(r, HEALTH_POLL_MS));
  }
  return false;
}

async function probeUrl(url: string): Promise<boolean> {
  try {
    const resp = await fetch(`${url}/health`, {
      signal: AbortSignal.timeout(2_000),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

async function probeFatStationRuntime(
  layerRange: string
): Promise<FatStationProbeResult> {
  try {
    const resp = await fetch(`${FAT_STATION_URL}/health`, {
      signal: AbortSignal.timeout(2_000),
    });
    if (!resp.ok) {
      return {
        healthy: false,
        matches: false,
        error: `fat-station HTTP ${resp.status}`,
      };
    }

    const body = (await resp.json()) as unknown;
    if (!isRecord(body)) {
      return {
        healthy: false,
        matches: false,
        error: 'fat-station health returned a non-object payload',
      };
    }

    const layers =
      typeof body['layers'] === 'string'
        ? normalizeLayerRange(body['layers'])
        : undefined;
    return {
      healthy: body['status'] === 'ok',
      matches:
        normalizeLayerRange(String(layers ?? '')) ===
        normalizeLayerRange(layerRange),
      status: typeof body['status'] === 'string' ? body['status'] : undefined,
      layers,
      hiddenDim: numericField(body, 'hidden_dim'),
      vocabSize: numericField(body, 'vocab_size'),
    };
  } catch (error: unknown) {
    return {
      healthy: false,
      matches: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function normalizeLayerRange(layerRange: string): string {
  return layerRange.trim().replace('..', '-');
}

async function waitUrlReady(
  url: string,
  timeoutMs = HEALTH_TIMEOUT_MS
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeUrl(url)) return true;
    await new Promise((r) => setTimeout(r, HEALTH_POLL_MS));
  }
  return false;
}

function spawnDetached(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    stdoutPath?: string;
    stderrPath?: string;
  } = {}
): void {
  const stdoutFd = options.stdoutPath
    ? openSync(options.stdoutPath, 'a')
    : 'ignore';
  const stderrFd = options.stderrPath
    ? openSync(options.stderrPath, 'a')
    : 'ignore';
  const proc = spawn(command, args, {
    cwd: options.cwd,
    detached: true,
    env: {
      ...process.env,
      PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      ...options.env,
    },
    stdio: ['ignore', stdoutFd, stderrFd],
  });
  proc.unref();
}

function buildFatStationSourceArgs(config: MoonshineStartupConfig): string[] {
  return config.rknotPath
    ? ['--rknot', config.rknotPath, '--dense', config.knotPath]
    : ['--knot', config.knotPath];
}

function moonshineSourceLabel(config: MoonshineStartupConfig): string {
  return config.rknotPath
    ? `rknot=${config.rknotPath}, dense=${config.knotPath}`
    : `knot=${config.knotPath}`;
}

// ---------- Guarded subagent inference hotpath ----------

// Stable id for the editor's leased inference subagent so reap/list can target
// it. Caste "breeder": this node is the persistent host for the editor's model.
const GUARDED_SUBAGENT_ID =
  process.env.ZEDGE_GUARDED_SUBAGENT_ID?.trim() || 'zedge-inference';
// Node binary name the allowlist resolves. Defaults to the basename of the
// preferred binary (fat-station-memo / fat-station). Override with
// ZEDGE_FAT_STATION_NODE if the allowlist exposes a different name.
const GUARDED_SUBAGENT_NODE =
  process.env.ZEDGE_FAT_STATION_NODE?.trim() ||
  (FAT_STATION_BIN ? basename(FAT_STATION_BIN) : 'fat-station');
const GUARDED_SUBAGENT_LEASE_SECS = Number(
  process.env.ZEDGE_GUARDED_SUBAGENT_LEASE_SECS ?? 60
);
const GUARDED_SUBAGENT_GRANT_TTL_SECS = Number(
  process.env.ZEDGE_GUARDED_SUBAGENT_GRANT_TTL_SECS ?? 86_400
);

// Resolved once per process. null = not yet resolved.
let guardedEnvCache: { env?: GuardedSubagentEnv; missing: string[] } | null =
  null;

function getGuardedEnv(): { env?: GuardedSubagentEnv; missing: string[] } {
  if (guardedEnvCache === null) {
    guardedEnvCache = resolveGuardedSubagentEnv(REPO_ROOT);
  }
  return guardedEnvCache;
}

/** Builds the env passed to the fat-station node (guarded or legacy). */
function buildFatStationNodeEnv(
  config: MoonshineStartupConfig
): NodeJS.ProcessEnv {
  return {
    GNOSIS_NUM_THREADS,
    // HTTP knots fetch tensors by range. The default 64-entry cache thrashes
    // on a 4B/32-layer model and makes the first local generation look hung.
    ...(isHttpUrl(config.knotPath)
      ? {
          KNOT_HTTP_TENSOR_CACHE_CAPACITY:
            process.env.KNOT_HTTP_TENSOR_CACHE_CAPACITY ?? '512',
          KNOT_HTTP_TENSOR_CACHE_BYTES:
            process.env.KNOT_HTTP_TENSOR_CACHE_BYTES ?? '4294967296',
          KNOT_HTTP_PREFETCH_RESIDENT:
            process.env.KNOT_HTTP_PREFETCH_RESIDENT ?? '1',
        }
      : {}),
    // The station's own /tokenize and /detokenize read this; without it the
    // resolved tokenizer only reached the :8080 shim and the station answered
    // ordinary text with a smoke-table 400.
    ...(config.tokenizerGgufPath
      ? { TOKENIZER_GGUF_PATH: config.tokenizerGgufPath }
      : {}),
    ...(config.tokenizerGgufUrl
      ? { TOKENIZER_GGUF_URL: config.tokenizerGgufUrl }
      : {}),
    ...(config.rknotPath ? { GNOSIS_RKNOT_DECODE_CACHE_BYTES } : {}),
    ...(GNOSIS_FFN_LEAKAGE_MODE ? { GNOSIS_FFN_LEAKAGE_MODE } : {}),
    ...(GNOSIS_FFN_GUARD_RMS_DELTA3_THRESHOLD
      ? { GNOSIS_FFN_GUARD_RMS_DELTA3_THRESHOLD }
      : {}),
    ...(GNOSIS_FFN_GUARD_MIN_LOGIT_MARGIN
      ? { GNOSIS_FFN_GUARD_MIN_LOGIT_MARGIN }
      : {}),
    ...(GNOSIS_FFN_GUARD_HIGH_CONFIDENCE_LOGIT_MARGIN
      ? { GNOSIS_FFN_GUARD_HIGH_CONFIDENCE_LOGIT_MARGIN }
      : {}),
    ...(GNOSIS_FFN_GUARD_ADMIT_WEATHER_CELLS
      ? { GNOSIS_FFN_GUARD_ADMIT_WEATHER_CELLS }
      : {}),
    RUST_BACKTRACE: '1',
  };
}

function isLokiEroticaModel(modelName: string): boolean {
  return modelName === LOKI_EROTICA_MOONSHINE_MODEL;
}

/** The fat-station argv after the source flags (port/role/layers). */
function buildFatStationServeArgs(layerRange: string): string[] {
  return ['--port', '8000', '--role', 'both', '--layers', layerRange];
}

/** Legacy bare detached spawn of the fat-station (the pre-guard hotpath). */
function legacySpawnFatStation(
  config: MoonshineStartupConfig,
  layerRange: string
): void {
  spawnDetached(
    FAT_STATION_BIN as string,
    [
      ...buildFatStationSourceArgs(config),
      ...buildFatStationServeArgs(layerRange),
    ],
    {
      env: buildFatStationNodeEnv(config),
      stdoutPath: '/tmp/moonshine-fat-station-launchd.out.log',
      stderrPath: '/tmp/moonshine-fat-station-launchd.err.log',
    }
  );
}

/**
 * Launches the fat-station. DEFAULT path is the guarded subagent: the node is
 * born UCAN-leased + sandboxed via monster-swarm / monster-resident. Falls back
 * to the legacy bare spawn when opted out (ZEDGE_GUARDED_SUBAGENT=0) or when a
 * required guarded piece is missing (logs a clear warning, never hard-fails the
 * editor). Returns true if a launch was issued.
 */
async function launchFatStation(
  config: MoonshineStartupConfig,
  layerRange: string
): Promise<boolean> {
  if (!isGuardedSubagentEnabled()) {
    console.log(
      `[moonshine] guarded subagent disabled (${guardedSubagentDisabledReason()}); ` +
        `using legacy bare spawn`
    );
    legacySpawnFatStation(config, layerRange);
    return true;
  }

  const guarded = getGuardedEnv();
  if (!guarded.env) {
    console.warn(
      `[moonshine] guarded subagent path unavailable, falling back to legacy ` +
        `bare spawn. Missing: ${guarded.missing.join('; ')}. ` +
        `Set ZEDGE_GUARDED_SUBAGENT=0 to silence and always use legacy.`
    );
    legacySpawnFatStation(config, layerRange);
    return true;
  }

  const nodeArgs = [
    ...buildFatStationSourceArgs(config),
    ...buildFatStationServeArgs(layerRange),
  ];
  console.log(
    `[moonshine] Birthing guarded fat-station subagent ` +
      `(id=${GUARDED_SUBAGENT_ID}, node=${GUARDED_SUBAGENT_NODE}, ` +
      `caste=scout, caps=net, lease=${GUARDED_SUBAGENT_LEASE_SECS}s, ` +
      `${moonshineSourceLabel(config)}, layers=${layerRange})`
  );
  // caste=scout (not breeder): this is a single editor-owned model host the
  // companion births and reaps on its own lifecycle. A breeder is protected by
  // the AntColony two-queen floor (the last breeder cannot be reaped), which
  // would make shutdown/model-switch reap fail and leak the lease-renewed node.
  // A scout reaps cleanly; "persistent during the session" is the editor keeping
  // it alive, not the swarm-survival invariant.
  const result = await guardedSubagentCreate(guarded.env, {
    node: GUARDED_SUBAGENT_NODE,
    id: GUARDED_SUBAGENT_ID,
    caste: 'scout',
    caps: ['net'],
    leaseSecs: GUARDED_SUBAGENT_LEASE_SECS,
    grantTtlSecs: GUARDED_SUBAGENT_GRANT_TTL_SECS,
    nodeArgs,
    extraEnv: buildFatStationNodeEnv(config),
  });
  if (result.ok) {
    console.log(
      `[moonshine] guarded fat-station spawned: ${result.output ?? 'ok'}`
    );
    return true;
  }

  console.warn(
    `[moonshine] guarded fat-station spawn failed (${result.error}); ` +
      `falling back to legacy bare spawn`
  );
  legacySpawnFatStation(config, layerRange);
  return true;
}

/**
 * Reaps the editor's leased inference subagent (revoke). Best-effort: no-op when
 * the guarded path is disabled or unavailable. The node dies at the next lease
 * tick. Exposed for shutdown / model-switch teardown.
 */
export async function reapGuardedInferenceSubagent(): Promise<void> {
  if (!isGuardedSubagentEnabled()) return;
  const guarded = getGuardedEnv();
  if (!guarded.env) return;
  const result = await guardedSubagentReap(guarded.env, GUARDED_SUBAGENT_ID);
  if (result.ok) {
    console.log(
      `[moonshine] reaped guarded fat-station subagent ${GUARDED_SUBAGENT_ID}`
    );
  } else {
    console.warn(
      `[moonshine] could not reap guarded subagent ${GUARDED_SUBAGENT_ID}: ` +
        `${result.error}`
    );
  }
}

function isLoopbackUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname);
  } catch {
    return false;
  }
}

function stopLocalListener(url: string, label: string): boolean {
  if (!isLoopbackUrl(url)) return false;

  let port: string;
  try {
    port = new URL(url).port;
  } catch {
    return false;
  }
  if (!port) return false;

  let output = '';
  try {
    output = execFileSync('lsof', [`-tiTCP:${port}`, '-sTCP:LISTEN'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return false;
  }

  const pids = output
    .split(/\s+/)
    .map((pid) => Number.parseInt(pid, 10))
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
      // console.log(`[moonshine] stopped stale ${label} listener pid=${pid}`);
    } catch (error: unknown) {
      console.warn(
        `[moonshine] could not stop stale ${label} listener pid=${pid}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  if (pids.length > 0) {
    try {
      const stillListening = execFileSync(
        'lsof',
        [`-tiTCP:${port}`, '-sTCP:LISTEN'],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }
      );
      const stubborn = stillListening
        .split(/\s+/)
        .map((pid) => Number.parseInt(pid, 10))
        .filter((pid) => Number.isInteger(pid) && pid > 0);
      for (const pid of stubborn) {
        try {
          process.kill(pid, 'SIGKILL');
          // console.log(`[moonshine] SIGKILL stale ${label} listener pid=${pid}`);
        } catch {
          // ignore
        }
      }
    } catch {
      // port is free
    }
  }

  return pids.length > 0;
}

async function probeFatStationEmbedHealth(
  maxMs = FAT_STATION_EMBED_PROBE_MAX_MS
): Promise<{ ok: boolean; elapsedMs: number; error?: string }> {
  const t0 = Date.now();
  try {
    const tokens = new Uint32Array([1, 2, 3]);
    const resp = await fetch(`${FAT_STATION_URL}/embed`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Position': '0',
        'X-Request-Id': 'zedge-embed-probe',
      },
      body: tokens,
      signal: AbortSignal.timeout(maxMs),
    });
    const elapsedMs = Date.now() - t0;
    if (!resp.ok) {
      return {
        ok: false,
        elapsedMs,
        error: `embed HTTP ${resp.status}`,
      };
    }
    const buf = await resp.arrayBuffer();
    if (buf.byteLength === 0) {
      return { ok: false, elapsedMs, error: 'embed returned empty body' };
    }
    if (elapsedMs > maxMs) {
      return {
        ok: false,
        elapsedMs,
        error: `embed slow (${elapsedMs}ms > ${maxMs}ms)`,
      };
    }
    return { ok: true, elapsedMs };
  } catch (error) {
    return {
      ok: false,
      elapsedMs: Date.now() - t0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function moonshineInferenceBusy(): boolean {
  return isCompanionInferenceBusy();
}

async function ensureFatStationResponsive(
  config: MoonshineStartupConfig,
  layerRange: string
): Promise<FatStationProbeResult> {
  let runtime = await probeFatStationRuntime(layerRange);
  if (moonshineInferenceBusy()) {
    if (runtime.healthy && runtime.matches) {
      return runtime;
    }
    console.log(
      '[moonshine] fat-station probe deferred — generation in progress'
    );
    return runtime;
  }

  if (!runtime.healthy) {
    if (await waitUrlReady(FAT_STATION_URL, 30_000)) {
      runtime = await probeFatStationRuntime(layerRange);
    }
  }

  const embedHealth =
    runtime.healthy && shouldRunFatStationEmbedProbe()
      ? await probeFatStationEmbedHealth()
      : { ok: runtime.healthy, elapsedMs: 0 };
  if (runtime.healthy && runtime.matches && embedHealth.ok) {
    return runtime;
  }

  if (moonshineInferenceBusy()) {
    console.log(
      '[moonshine] fat-station probe deferred — generation in progress'
    );
    return runtime;
  }

  const reason =
    embedHealth.error ??
    runtime.error ??
    runtime.layers ??
    'unknown fat-station fault';
  console.warn(
    `[moonshine] fat-station not responsive (${reason}); restarting local listener`
  );
  if (stopLocalListener(FAT_STATION_URL, 'fat-station')) {
    await allowStoppedPortsToClose();
  }
  await launchFatStation(config, layerRange);
  if (!(await waitUrlReady(FAT_STATION_URL))) {
    return {
      healthy: false,
      matches: false,
      error: 'fat-station did not become healthy after restart',
    };
  }

  runtime = await probeFatStationRuntime(layerRange);
  const embedAfterRestart =
    runtime.healthy && shouldRunFatStationEmbedProbe()
      ? await probeFatStationEmbedHealth()
      : { ok: runtime.healthy, elapsedMs: 0 };
  if (!runtime.healthy || !runtime.matches || !embedAfterRestart.ok) {
    return {
      ...runtime,
      healthy: false,
      matches: false,
      error:
        embedAfterRestart.error ??
        runtime.error ??
        'fat-station embed probe failed after restart',
    };
  }
  if (shouldRunFatStationEmbedProbe()) {
    console.log(
      `[moonshine] fat-station embed probe ok in ${embedAfterRestart.elapsedMs}ms`
    );
  }
  return runtime;
}

export interface MoonshineRepairResult {
  ok: boolean;
  deferred?: boolean;
  steps: string[];
  error?: string;
  startupModel?: string;
}

/** Hard-reset local Moonshine listeners and wait for the configured model (doctor / CLI). */
export async function repairMoonshineStack(): Promise<MoonshineRepairResult> {
  const steps: string[] = [];
  if (moonshineInferenceBusy()) {
    return {
      ok: false,
      deferred: true,
      steps,
      error: 'inference in progress — retry after the active chat finishes',
    };
  }

  const config = resolveStartupConfig();
  steps.push(`target model: ${config.modelName}`);

  if (stopLocalListener(MOONSHINE_URL, 'OpenAI-compatible')) {
    steps.push('stopped listener on :8080');
  }
  if (stopLocalListener(FAT_STATION_URL, 'fat-station')) {
    steps.push('stopped listener on :8000');
  }
  await allowStoppedPortsToClose();
  steps.push('waiting for ports to close');

  try {
    await ensureMoonshineRunning();
  } catch (error: unknown) {
    return {
      ok: false,
      steps,
      startupModel: config.modelName,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const ready = await isMoonshineRuntimeReady(config);
  if (!ready) {
    return {
      ok: false,
      steps: [
        ...steps,
        'ensureMoonshineRunning completed but runtime not ready',
      ],
      startupModel: config.modelName,
      error: 'moonshine runtime not ready after repair',
    };
  }

  steps.push('moonshine runtime ready');
  return { ok: true, steps, startupModel: config.modelName };
}

async function allowStoppedPortsToClose(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 1_500));
}

async function startLocalMoonshine(
  config = resolveStartupConfig()
): Promise<boolean> {
  if (!FAT_STATION_BIN || !existsSync(FAT_STATION_BIN)) {
    console.warn('[moonshine] local fat-station binary not found');
    return false;
  }
  if (!TSX_CLI || !existsSync(TSX_CLI)) {
    console.warn('[moonshine] local tsx CLI not found');
    return false;
  }
  if (!sourceExists(config.knotPath)) {
    console.warn(`[moonshine] dense knot source not found: ${config.knotPath}`);
    return false;
  }
  if (config.rknotPath && !existsSync(config.rknotPath)) {
    console.warn(`[moonshine] rknot file not found: ${config.rknotPath}`);
    return false;
  }

  const { modelName, layerRange, tokenizerJsonPath } = config;
  const tokenizerGgufUrl = config.tokenizerGgufUrl;
  const tokenizerGgufPath = await materializeTokenizerGguf(config);

  const fatStationRuntime = await ensureFatStationResponsive(
    config,
    layerRange
  );
  if (!fatStationRuntime.healthy || !fatStationRuntime.matches) {
    console.warn(
      `[moonshine] local fat-station is not ready for ${layerRange}: ` +
        `${fatStationRuntime.error ?? fatStationRuntime.layers ?? 'unknown'}`
    );
    return false;
  }

  const existingOpenAiShim = await probeExpectedModel(
    modelName,
    fatStationRuntime
  );
  const openAiPortListening = await probeUrl(MOONSHINE_URL);
  if (
    openAiPortListening &&
    existingOpenAiShim.healthy &&
    existingOpenAiShim.matches
  ) {
    return true;
  }

  if (moonshineInferenceBusy()) {
    console.log(
      '[moonshine] OpenAI-compatible listener repair deferred — generation in progress'
    );
    return false;
  }

  if (existingOpenAiShim.healthy && existingOpenAiShim.mismatchReason) {
    console.warn(
      `[moonshine] existing OpenAI-compatible shim runtime mismatch: ` +
        `${existingOpenAiShim.mismatchReason}; restarting local listener`
    );
  }

  stopLocalListener(MOONSHINE_URL, 'OpenAI-compatible');
  await allowStoppedPortsToClose();
  if (await probeUrl(MOONSHINE_URL)) {
    console.warn(
      '[moonshine] port 8080 still occupied after stop; deferring shim spawn'
    );
    return false;
  }

  if (!(await probeUrl(FAT_STATION_URL))) {
    await launchFatStation(config, layerRange);
    if (!(await waitUrlReady(FAT_STATION_URL))) {
      console.warn('[moonshine] local fat-station did not become healthy');
      return false;
    }
  }

  // console.log('[moonshine] Starting local OpenAI-compatible shim');
  spawnDetached(process.execPath, [TSX_CLI, OPENAI_COMPAT_ENTRY], {
    cwd: OPENAI_COMPAT_CWD,
    env: {
      FAT_STATION_URL,
      PORT: '8080',
      MODEL_NAME: modelName,
      // Zed (and other clients) address the local runtime by the product label
      // `gnosis-local`, not by the knot that happens to be cached. The shim
      // 400s `model_not_loaded` for any name outside its alias set, so without
      // this every "Gnosis Local (Moonshine)" request failed even though the
      // runtime IS the local model. An explicit MODEL_ALIASES still wins.
      MODEL_ALIASES: process.env.MODEL_ALIASES ?? DEFAULT_MOONSHINE_MODEL,
      AGENTIC: '0',
      // fat-station-memo lacks /amplituhedron/* — disable coordinator overhead.
      GNOSIS_AMPLITUHEDRON_COORDINATOR: '0',
      // Single-window prefill can wedge under concurrent Zed requests.
      MOONSHINE_PREFILL_WINDOWS: '0',
      // Without this the shim's prompt cap stays at the 512-token prefill
      // window and every agent turn fails `context_length_exceeded`.
      MOONSHINE_MAX_PROMPT_TOKENS,
      ...(isLokiEroticaModel(modelName) ? { THOTH_LIQUID_MEMORY: '0' } : {}),
      ...(isLokiEroticaModel(modelName)
        ? { MOONSHINE_SKYMESH_CACHE: '0' }
        : {}),
      ...(isLokiEroticaModel(modelName)
        ? { MOONSHINE_DISABLE_NATIVE_GENERATE: '1' }
        : {}),
      TERMINAL_PROSODY: 'off',
      MOONSHINE_MEMO_ENABLED: process.env.ZEDGE_MOONSHINE_MEMO_ENABLED ?? '0',
      MOONSHINE_MEMO_TAU_SQUARED:
        process.env.ZEDGE_MOONSHINE_MEMO_TAU_SQUARED ?? '0',
      MOONSHINE_MEMO_MAX_ENTRIES:
        process.env.ZEDGE_MOONSHINE_MEMO_MAX_ENTRIES ?? '8192',
      ...(GNOSIS_FFN_LEAKAGE_MODE ? { GNOSIS_FFN_LEAKAGE_MODE } : {}),
      ...(GNOSIS_FFN_GUARD_RMS_DELTA3_THRESHOLD
        ? { GNOSIS_FFN_GUARD_RMS_DELTA3_THRESHOLD }
        : {}),
      ...(process.env.ZEDGE_MOONSHINE_AUX_KNOT
        ? { AUX_KNOT_PATH: process.env.ZEDGE_MOONSHINE_AUX_KNOT }
        : {}),
      ...(tokenizerGgufPath ? { TOKENIZER_GGUF_PATH: tokenizerGgufPath } : {}),
      ...(tokenizerGgufUrl ? { TOKENIZER_GGUF_URL: tokenizerGgufUrl } : {}),
    },
    stdoutPath: '/tmp/moonshine-openai-compat-launchd.out.log',
    stderrPath: '/tmp/moonshine-openai-compat-launchd.err.log',
  });

  return await waitReadyForModel(modelName, fatStationRuntime);
}

async function isDockerDaemonAvailable(): Promise<boolean> {
  const now = Date.now();
  if (
    dockerDaemonAvailable !== null &&
    now - dockerDaemonProbeAt < DOCKER_DAEMON_PROBE_TTL_MS
  ) {
    return dockerDaemonAvailable;
  }
  dockerDaemonProbeAt = now;
  try {
    await new Promise<void>((resolve, reject) => {
      const proc = spawn('docker', ['info'], {
        stdio: 'ignore',
      });
      proc.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`docker info exited ${code ?? 'unknown'}`));
      });
      proc.on('error', reject);
    });
    dockerDaemonAvailable = true;
  } catch {
    dockerDaemonAvailable = false;
    if (!dockerDaemonWarned) {
      dockerDaemonWarned = true;
      console.warn(
        '[moonshine] Docker daemon is not running — skipping container startup. ' +
          'Start Docker Desktop, or build the local fat-station binary ' +
          '(`pnpm run a0 -- run distributed-inference:build`). ' +
          'Run `pnpm run zedge:doctor` for a full diagnosis.'
      );
    }
  }
  return dockerDaemonAvailable;
}

export interface MoonshineStartupDiagnostics {
  fatStationBinary: string | null;
  dockerDaemon: boolean;
  moonshineUrl: string;
  fatStationUrl: string;
  composeFile: string;
  startupModel: string;
  knotPath: string;
  knotPresentLocally: boolean;
  embedProbeEnabled: boolean;
  inferenceBusy: boolean;
}

/** Summarize why Moonshine may not start (for /probe/doctor and CLI). */
export async function getMoonshineStartupDiagnostics(): Promise<MoonshineStartupDiagnostics> {
  const config = resolveStartupConfig();
  return {
    fatStationBinary: FAT_STATION_BIN ?? null,
    dockerDaemon: await isDockerDaemonAvailable(),
    moonshineUrl: MOONSHINE_URL,
    fatStationUrl: FAT_STATION_URL,
    composeFile: COMPOSE_FILE,
    startupModel: config.modelName,
    knotPath: config.knotPath,
    knotPresentLocally:
      !isHttpUrl(config.knotPath) && existsSync(config.knotPath),
    embedProbeEnabled: shouldRunFatStationEmbedProbe(),
    inferenceBusy: moonshineInferenceBusy(),
  };
}

async function startDockerMoonshine(
  config = resolveStartupConfig()
): Promise<boolean> {
  if (!(await isDockerDaemonAvailable())) {
    return false;
  }
  if (!existsSync(COMPOSE_FILE)) {
    console.warn(
      `[moonshine] compose file not found: ${COMPOSE_FILE} — set ZEDGE_MOONSHINE_COMPOSE_FILE to override`
    );
    return false;
  }
  if (config.rknotPath && !existsSync(RKNOT_COMPOSE_FILE)) {
    console.warn(
      `[moonshine] RKNOT compose file not found: ${RKNOT_COMPOSE_FILE} — ` +
        `set ZEDGE_MOONSHINE_RKNOT_COMPOSE_FILE to override`
    );
    return false;
  }

  const composeArgs = ['compose', '-f', COMPOSE_FILE];
  const composeEnv: NodeJS.ProcessEnv = { ...process.env };
  if (config.rknotPath) {
    composeArgs.push('-f', RKNOT_COMPOSE_FILE);
    composeEnv.MOONSHINE_MESH_RKNOT_HOST_PATH = config.rknotPath;
    composeEnv.MOONSHINE_MESH_DENSE_SOURCE = config.knotPath;
    composeEnv.MOONSHINE_MESH_LAYERS = config.layerRange;
    composeEnv.MODEL_NAME = config.modelName;
    if (config.tokenizerJsonPath) {
      composeEnv.GEMMA4_TOKENIZER_JSON = config.tokenizerJsonPath;
    }
    composeEnv.GNOSIS_RKNOT_DECODE_CACHE_BYTES =
      GNOSIS_RKNOT_DECODE_CACHE_BYTES;
  }
  composeArgs.push('up', '-d');
  if (!DOCKER_COMPOSE_BUILD_ENABLED) {
    composeArgs.push('--no-build');
  }
  composeArgs.push('fat-station', 'openai-compat');

  console.log(
    '[moonshine] Starting fat-station + openai-compat via docker compose ' +
      `(${config.modelName}, ${moonshineSourceLabel(config)}, ` +
      `build=${DOCKER_COMPOSE_BUILD_ENABLED ? 'enabled' : 'disabled'})...`
  );
  try {
    await new Promise<void>((resolve, reject) => {
      const proc = spawn('docker', composeArgs, {
        stdio: 'inherit',
        env: composeEnv,
      });
      proc.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`docker compose up exited with code ${code}`));
      });
      proc.on('error', reject);
    });
  } catch (error: unknown) {
    console.warn(
      `[moonshine] docker startup failed: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return false;
  }

  // console.log('[moonshine] Waiting for /health...');
  return await waitReadyForModel(config.modelName);
}

/**
 * Handles the zedge ensure Moonshine Running workflow.
 */
export async function ensureMoonshineRunning(): Promise<void> {
  armMoonshineDemand();
  if (ensureMoonshineInFlight) {
    await ensureMoonshineInFlight;
    return;
  }
  ensureMoonshineInFlight = ensureMoonshineRunningInner();
  try {
    await ensureMoonshineInFlight;
  } finally {
    ensureMoonshineInFlight = null;
  }
}

async function ensureMoonshineRunningInner(): Promise<void> {
  if (isQwenLaneProvisioned()) {
    return;
  }
  if (moonshineInferenceBusy()) {
    console.log(
      '[moonshine] generation in progress; deferring listener repair'
    );
    return;
  }
  const startupConfig = resolveStartupConfig();
  const fatStationRuntime = await probeFatStationRuntime(
    startupConfig.layerRange
  );
  const probeResult = await probeExpectedModel(
    startupConfig.modelName,
    fatStationRuntime.healthy && fatStationRuntime.matches
      ? fatStationRuntime
      : undefined
  );
  if (
    probeResult.healthy &&
    probeResult.matches &&
    fatStationRuntime.healthy &&
    fatStationRuntime.matches
  ) {
    // console.log('[moonshine] OpenAI-compatible endpoint already running');
    return;
  }

  if (probeResult.healthy) {
    if (moonshineInferenceBusy()) {
      console.log(
        '[moonshine] listener repair deferred — generation in progress'
      );
      return;
    }
    const reason = !probeResult.modelMatches
      ? `expected ${startupConfig.modelName}`
      : probeResult.mismatchReason
      ? `runtime mismatch (${probeResult.mismatchReason})`
      : `fat-station is not ready for ${startupConfig.layerRange}`;
    console.warn(
      `[moonshine] existing OpenAI-compatible endpoint exposes ` +
        `${probeResult.models.join(', ') || 'no models'}, ${reason}; ` +
        `restarting local listener`
    );
    if (stopLocalListener(MOONSHINE_URL, 'OpenAI-compatible')) {
      await allowStoppedPortsToClose();
    }
  }

  const ready =
    (await startLocalMoonshine(startupConfig)) ||
    (await startDockerMoonshine(startupConfig));
  if (ready) {
    // console.log('[moonshine] Ready');
  } else {
    console.warn(
      '[moonshine] Did not become healthy within timeout — inference will fail until container is up'
    );
  }
}

async function isMoonshineRuntimeReady(
  startupConfig = resolveStartupConfig()
): Promise<boolean> {
  const fatStationRuntime = await probeFatStationRuntime(
    startupConfig.layerRange
  );
  if (!fatStationRuntime.healthy || !fatStationRuntime.matches) return false;

  if (shouldRunFatStationEmbedProbe()) {
    const embedHealth = await probeFatStationEmbedHealth();
    if (!embedHealth.ok) {
      return false;
    }
  }

  const probeResult = await probeExpectedModel(
    startupConfig.modelName,
    fatStationRuntime
  );
  return probeResult.healthy && probeResult.matches;
}

/**
 * Handles the zedge start Moonshine Runtime Watchdog workflow.
 */
export function startMoonshineRuntimeWatchdog(): void {
  if (process.env.ZEDGE_MOONSHINE_WATCHDOG === '0') return;
  if (watchdogInterval !== null) return;
  if (!Number.isFinite(WATCHDOG_INTERVAL_MS) || WATCHDOG_INTERVAL_MS <= 0) {
    return;
  }

  watchdogInterval = setInterval(() => {
    if (watchdogRepair !== null) return;
    watchdogRepair = (async () => {
      try {
        const busy = moonshineInferenceBusy();
        const ready = busy ? false : await isMoonshineRuntimeReady();
        const action = moonshineWatchdogShouldRepair({
          demandArmed: isMoonshineDemandArmed(),
          inferenceBusy: busy,
          runtimeReady: ready,
        });
        if (action === 'idle' || action === 'busy') {
          return;
        }
        if (action === 'ready') {
          watchdogConsecutiveFailures = 0;
          return;
        }
        watchdogConsecutiveFailures += 1;
        if (watchdogConsecutiveFailures < 1) return;
        if (!FAT_STATION_BIN && !(await isDockerDaemonAvailable())) {
          if (watchdogConsecutiveFailures === 2) {
            console.warn(
              '[moonshine] runtime still down (no fat-station binary, Docker off); ' +
                'pausing repair attempts until `pnpm run zedge:doctor` fixes the host'
            );
          }
          watchdogConsecutiveFailures = 99;
          return;
        }
        watchdogConsecutiveFailures = 0;
        console.warn('[moonshine] runtime degraded; repairing local listeners');
        await ensureMoonshineRunning();
      } catch (error: unknown) {
        console.warn(
          `[moonshine] runtime watchdog failed: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      } finally {
        watchdogRepair = null;
      }
    })();
  }, WATCHDOG_INTERVAL_MS);
  watchdogInterval.unref?.();
}
