/**
 * Zedge Companion HTTP Server (v2.0)
 *
 * localhost:7331 — OpenAI-compatible proxy + compute pool + mesh + superinference + ACP agent + forge
 */

import { spawn as nodeSpawn } from 'child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { relative as relativePath, resolve as resolvePath } from 'node:path';
import {
  XGnosisServer,
  type RequestPayload,
  type ResponsePayload,
  type XGnosisControlSurface,
} from '@a0n/x-gnosis/server';
import { resolveGnosisUringCommand } from '@a0n/x-gnosis/gnosis-uring-command';

import {
  infer,
  inferFim,
  prewarmMoonshinePrompt,
  buildFimPrompt,
  getModels,
  getLiveMoonshineRuntimeHealth,
  getMoonshineCacheStatus,
  clearMoonshineCaches,
  embed,
  createSSEProxyStream,
  getRecentLogs,
  clearLogs,
  appendInferenceDiagnostic,
  tryKenDirect,
} from './inference-bridge.ts';
import type { TierAttempt } from './inference-bridge.ts';
import { aetherLocalRuntime } from './aether-local-runtime.ts';
import { getOwnedCompanionActivity } from './companion-activity.ts';
import { fimCache, fimCacheKey, speculativePrefetch } from './fim-cache.ts';
import { joinPool, leavePool, getPoolStatus } from './compute-node.ts';
import { getRecentFeedback, recordFeedback } from './feedback-log.ts';
import { getCompanionPort, getZedgeConfig, saveZedgeConfig } from './config.ts';
import {
  getKnownZedgeModel,
  isFallbackSelectableModel,
  normalizeZedgeModelId,
} from './model-catalog.ts';
import { handleBabelfishRequest } from './babelfish-routes.ts';
import {
  startMesh,
  stopMesh,
  getMeshStatus,
  handlePeerRequest,
} from './p2p-mesh.ts';
import { login, logout, whoami } from './auth.ts';
import {
  getTierHealth,
  getProbeResults,
  getFastestTier,
} from './latency-probe.ts';
import { runInferenceSelfTest } from './selftest.ts';
import {
  createResilientStream,
  getActiveSessions,
} from './stream-reconnect.ts';
import { superinfer, recursiveSuperinfer } from './superinference.ts';
import type { CollapseStrategy, RecursiveRequest } from './superinference.ts';
import {
  createSession,
  getSession,
  deleteSession,
  agentTurn,
} from './acp-agent.ts';
import type { AgentCapabilities } from './acp-agent.ts';
import {
  encode as binaryEncode,
  decode as binaryDecode,
  isValidFrame,
  CONTENT_TYPE as BINARY_CONTENT_TYPE,
} from './binary-protocol.ts';
import type { ChatCompletionRequest } from './inference-bridge.ts';
import type { ForgeBridge } from './forge-bridge.ts';
import type { CeraBridge } from './cera-bridge.ts';
import type { EditRange } from './edit-preview.ts';
import type { JsonRpcRequest } from './mcp-stdio.ts';
import {
  superinferWithPreset,
  getCompositionPreset,
  COMPOSITION_PRESETS,
} from './superinference.ts';
import { shouldStreamChatCompletion } from './chat-request.ts';
import {
  applyConversationPromptBudget,
  applySystemPromptBudget,
  shouldSkipHeavySystemContext,
} from './prompt-budget.ts';
import {
  configureTtsRelay,
  getTtsRelayStatus,
  handleTtsSpeakRequest,
  handleTtsPreviewRequest,
  listTtsVoices,
} from './tts-relay.ts';
import {
  extractPrefillWindowId,
  handlePrefillWindowRequest,
  requestWithPrefillWindow,
} from './prefill-window.ts';
import {
  handleVoiceCapabilitiesRequest,
  handleVoiceConfigRequest,
  handleVoiceListenRequest,
  handleVoiceSayRequest,
  handleVoiceStatusRequest,
} from './voice-relay.ts';

const READY_REQUIRED_TOOL_NAMES = [
  'zedge_workspace',
  'zedge_preview_range_replace',
  'zedge_apply_edit_preview',
  'zedge_tts_speak',
  'zedge_babelfish_code',
  'zedge_daydream',
] as const;
const READINESS_RUNTIME_TIMEOUT_MS = Number(
  process.env.ZEDGE_READINESS_RUNTIME_TIMEOUT_MS ?? 5_000
);

const LOCAL_TREE_IGNORED_NAMES = new Set([
  '.git',
  '.edgework',
  '.next',
  '.turbo',
  'build',
  'coverage',
  'dist',
  'node_modules',
  'target',
]);

interface LocalWorkspaceTreeEntry {
  path: string;
  type: 'file' | 'directory';
  size?: number;
  children?: LocalWorkspaceTreeEntry[];
}

function getWorkspaceRootPath(): string {
  return resolvePath(process.env.AEON_ROOT || process.cwd());
}

function numberSearchParam(
  url: URL,
  name: string,
  fallback: number,
  min: number,
  max: number
): number {
  const raw = Number(url.searchParams.get(name));
  if (!Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(raw)));
}

function buildLocalWorkspaceTree(url: URL): {
  source: 'local';
  root: string;
  maxDepth: number;
  maxEntries: number;
  truncated: boolean;
  entries: LocalWorkspaceTreeEntry[];
} {
  const root = getWorkspaceRootPath();
  const maxDepth = numberSearchParam(url, 'depth', 3, 1, 8);
  const maxEntries = numberSearchParam(url, 'max_entries', 400, 25, 2_000);
  let seen = 0;
  let truncated = false;

  function visit(directory: string, depth: number): LocalWorkspaceTreeEntry[] {
    if (seen >= maxEntries) {
      truncated = true;
      return [];
    }

    const entries: LocalWorkspaceTreeEntry[] = [];
    let dirents;
    try {
      dirents = readdirSync(directory, { withFileTypes: true });
    } catch {
      return entries;
    }

    for (const dirent of dirents) {
      if (seen >= maxEntries) {
        truncated = true;
        break;
      }
      if (LOCAL_TREE_IGNORED_NAMES.has(dirent.name)) continue;

      const absolutePath = resolvePath(directory, dirent.name);
      const relative = relativePath(root, absolutePath);
      if (relative.startsWith('..')) continue;

      seen += 1;
      if (dirent.isDirectory()) {
        entries.push({
          path: relative,
          type: 'directory',
          children: depth < maxDepth ? visit(absolutePath, depth + 1) : [],
        });
      } else if (dirent.isFile()) {
        let size = 0;
        try {
          size = statSync(absolutePath).size;
        } catch {
          // Keep unreadable files visible without size metadata.
        }
        entries.push({ path: relative, type: 'file', size });
      }
    }

    return entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return a.path.localeCompare(b.path);
    });
  }

  return {
    source: 'local',
    root,
    maxDepth,
    maxEntries,
    truncated,
    entries: visit(root, 1),
  };
}

async function getReadinessProbePayload(): Promise<{
  status: 'ready' | 'degraded';
  ready: boolean;
  checks: {
    controlPlane: {
      ready: boolean;
      toolCount: number;
      missingTools: string[];
      cached: boolean;
      durationMs: number;
      error?: string;
    };
    moonshine: {
      ready: boolean;
      models: string[];
      openAi: {
        ready: boolean;
        status?: string;
        model?: string;
        hiddenDim?: number;
        vocabSize?: number;
        layers?: string;
        runtimeMatches?: boolean;
        error?: string;
      };
      fatStation: {
        ready: boolean;
        status?: string;
        layers?: string;
        hiddenDim?: number;
        vocabSize?: number;
        error?: string;
      };
      error?: string;
    };
  };
}> {
  let controlPlane = {
    ready: false,
    toolCount: 0,
    missingTools: [...READY_REQUIRED_TOOL_NAMES],
    cached: false,
    durationMs: 0,
  } as {
    ready: boolean;
    toolCount: number;
    missingTools: string[];
    cached: boolean;
    durationMs: number;
    error?: string;
  };

  try {
    const { preflightLocalTools } = await import('./local-mcp.ts');
    const preflight = await preflightLocalTools();
    const toolNames = new Set(preflight.tools.map((tool) => tool.name));
    const missingTools = READY_REQUIRED_TOOL_NAMES.filter(
      (toolName) => !toolNames.has(toolName)
    );
    controlPlane = {
      ready: missingTools.length === 0,
      toolCount: preflight.tools.length,
      missingTools,
      cached: preflight.cached,
      durationMs: preflight.durationMs,
    };
  } catch (error) {
    controlPlane = {
      ...controlPlane,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  let moonshine = {
    ready: false,
    models: [] as string[],
    openAi: { ready: false },
    fatStation: { ready: false },
  } as {
    ready: boolean;
    models: string[];
    openAi: {
      ready: boolean;
      status?: string;
      model?: string;
      hiddenDim?: number;
      vocabSize?: number;
      layers?: string;
      runtimeMatches?: boolean;
      error?: string;
    };
    fatStation: {
      ready: boolean;
      status?: string;
      layers?: string;
      hiddenDim?: number;
      vocabSize?: number;
      error?: string;
    };
    error?: string;
  };

  try {
    const runtime = await getLiveMoonshineRuntimeHealth(
      Number.isFinite(READINESS_RUNTIME_TIMEOUT_MS) &&
        READINESS_RUNTIME_TIMEOUT_MS > 0
        ? READINESS_RUNTIME_TIMEOUT_MS
        : 5_000
    );
    moonshine = {
      ready:
        runtime.models.length > 0 &&
        runtime.openAi.ready &&
        runtime.openAi.runtimeMatches === true &&
        runtime.fatStation.ready,
      models: runtime.models.map((model) => model.id),
      openAi: runtime.openAi,
      fatStation: runtime.fatStation,
    };
  } catch (error) {
    moonshine = {
      ...moonshine,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const ready = controlPlane.ready;
  return {
    status: ready && moonshine.ready ? 'ready' : 'degraded',
    ready,
    checks: {
      controlPlane,
      moonshine,
    },
  };
}
// Gnosis modules -- lazy-loaded to avoid blocking the event loop at startup.
// The file watcher, incremental checker, and betty compiler are CPU-heavy, and
// scanning the entire workspace directory on import would delay the companion
// listener from becoming responsive.
let _gnosisWatcher: any = null;
let _gnosisModules: {
  BettyCompiler: any;
  checkTypeScriptWithGnosis: any;
  generateAutofixSuggestions: any;
} | null = null;
const gnosisSseClients = new Set<ReadableStreamDefaultController>();
let _gnosisInitStarted = false;

async function ensureGnosisModules() {
  if (_gnosisModules) return _gnosisModules;
  const [betty, tsCheck, tsAutofix] = await Promise.all([
    import('@a0n/gnosis/betty/compiler'),
    import('@a0n/gnosis/ts-check'),
    import('@a0n/gnosis/ts-check-autofix'),
  ]);
  _gnosisModules = {
    BettyCompiler: betty.BettyCompiler,
    checkTypeScriptWithGnosis: tsCheck.checkTypeScriptWithGnosis,
    generateAutofixSuggestions: tsAutofix.generateAutofixSuggestions,
  };
  return _gnosisModules;
}

/** Start gnosis file watcher -- called after server is listening. */
export function startGnosisWatcher(): void {
  if (_gnosisInitStarted) return;
  _gnosisInitStarted = true;

  import('@a0n/gnosis/ts-check-watcher')
    .then(({ GnosisFileWatcher }) => {
      _gnosisWatcher = new GnosisFileWatcher({
        debounceMs: 500,
        enableAutofix: true,
      });
      _gnosisWatcher.addListener((event: any) => {
        if (event.type === 'check-complete' && event.result) {
          const payload = JSON.stringify({
            type: 'topology-update',
            filePath: event.filePath,
            timestamp: event.timestamp,
            nodes: event.result.topology.nodes,
            edges: event.result.topology.edges,
            metrics: event.result.metrics,
            diagnostics: event.result.diagnostics,
            autofixes: event.autofixes ?? [],
          });
          const encoder = new TextEncoder();
          for (const controller of gnosisSseClients) {
            try {
              controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
            } catch {
              gnosisSseClients.delete(controller);
            }
          }

          // Auto-refresh code index on file change
          if (event.filePath) {
            import('./code-index.ts')
              .then(({ codeIndex }) => {
                void codeIndex.reindexFile(event.filePath);
              })
              .catch(() => {});
          }
        }
      });
      const workspaceRoot = process.env.AEON_ROOT || process.cwd();
      void _gnosisWatcher.watchDirectory(workspaceRoot);
      // console.log(`[zedge] Gnosis file watcher started for ${workspaceRoot}`);
    })
    .catch((err) => {
      console.warn(`[zedge] Gnosis file watcher failed to start: ${err}`);
    });
}
import type { VfsBridge } from './vfs-bridge.ts';
import type { CollabBridge, CollabPresenceUpdate } from './collab-bridge.ts';
import type { KernelBridge } from './kernel-bridge.ts';
import type {
  CapacitorBridge,
  ProjectionType,
  CodeBlock,
} from './capacitor-bridge.ts';
import type { CrdtBridge } from './crdt-bridge.ts';
import {
  generateInvite,
  parseRoomUcan,
  isRoomUcanExpired,
} from './ucan-scope.ts';
import type { ZedgeAccessMode } from './ucan-scope.ts';
import type { UcanBridge, AgentMode } from './ucan-bridge.ts';
import type { UcanCapability } from '@a0n/auth';
import { AgentParticipant } from './agent-participant.ts';
import type { AgentEdit, AgentReplacement } from './agent-participant.ts';
import { getMarketStatus } from './compute-node.ts';

// --- Shell exec helper (replaces Bun.spawn) ---

/** Characters that could escape a shell argument and cause injection */
const SHELL_METACHAR_RE = /[;&|`$(){}[\]!#~<>\\'"]/;

function execShell(
  command: string,
  options: { cwd?: string; timeout?: number } = {}
): Promise<{ output: string; exitCode: number }> {
  // Reject commands containing shell metacharacters beyond the allowed prefix.
  // The caller is responsible for verifying the prefix (e.g. "edgework " or "aeon ").
  // This is a defense-in-depth measure against injection via the argument portion.
  const spaceIdx = command.indexOf(' ');
  const argsPortion = spaceIdx >= 0 ? command.slice(spaceIdx + 1) : '';
  if (SHELL_METACHAR_RE.test(argsPortion)) {
    return Promise.resolve({
      output:
        'Rejected: command arguments contain disallowed shell metacharacters',
      exitCode: 1,
    });
  }

  return new Promise((resolve) => {
    const proc = nodeSpawn('bash', ['-c', command], {
      cwd: options.cwd ?? process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    proc.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
    proc.stderr?.on('data', (chunk: Buffer) => chunks.push(chunk));

    let timer: ReturnType<typeof setTimeout> | undefined;
    if (options.timeout) {
      timer = setTimeout(() => {
        proc.kill('SIGTERM');
      }, options.timeout);
    }

    proc.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({
        output: Buffer.concat(chunks).toString('utf-8'),
        exitCode: code ?? 1,
      });
    });
    proc.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ output: err.message, exitCode: 1 });
    });
  });
}

// --- Request body types ---

interface ChatRequestBody {
  model?: string;
  messages?: Array<{ role: string; content: string }>;
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  auto_tools?: boolean;
  execute_tools?: boolean;
  tool_choice?: unknown;
  tools?: unknown[];
  max_tool_rounds?: number;
  response_format?: unknown;
}

interface CompletionRequestBody extends ChatRequestBody {
  prompt?: string;
}

interface EmbeddingRequestBody {
  input?: string | string[];
  model?: string;
}

function parseAgenticHeader(value: string | null): boolean | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (
    ['1', 'true', 'on', 'yes', 'tools', 'auto', 'agentic'].includes(normalized)
  ) {
    return true;
  }
  if (['0', 'false', 'off', 'no', 'none', 'bare'].includes(normalized)) {
    return false;
  }
  return null;
}

function shouldUseCompanionAgentic(
  req: Request,
  body: ChatRequestBody
): boolean {
  const headerDecision = parseAgenticHeader(req.headers.get('x-zedge-agentic'));
  if (headerDecision !== null) return headerDecision;

  if (body.auto_tools === true || body.execute_tools === true) return true;
  if (Array.isArray(body.tools) && body.tools.length > 0) return true;
  if (body.tool_choice !== undefined && body.tool_choice !== null) {
    return body.tool_choice !== 'none';
  }
  return false;
}

function summarizeChatRouting(
  req: Request,
  body: ChatRequestBody,
  agentic: boolean
): string {
  const toolCount = Array.isArray(body.tools) ? body.tools.length : 0;
  const toolChoice =
    body.tool_choice === undefined ? 'unset' : JSON.stringify(body.tool_choice);
  return [
    `[chat-route] agentic=${agentic}`,
    `stream=${body.stream === true}`,
    `tools=${toolCount}`,
    `tool_choice=${toolChoice}`,
    `auto_tools=${body.auto_tools === true}`,
    `execute_tools=${body.execute_tools === true}`,
    `x_agentic=${req.headers.get('x-zedge-agentic') ?? ''}`,
    `accept=${req.headers.get('accept') ?? ''}`,
  ].join(' ');
}

function isTitleGenerationRequest(body: ChatRequestBody): boolean {
  const rawContent = body.messages?.at(-1)?.content;
  const last = Array.isArray(rawContent)
    ? rawContent
        .map((part) =>
          part && typeof part === 'object' && 'text' in part
            ? String((part as { text?: unknown }).text ?? '')
            : '',
        )
        .join('\n')
        .toLowerCase()
    : String(rawContent ?? '').toLowerCase();
  return (
    last.includes('generate a concise') &&
    last.includes('title for this conversation')
  );
}

function fastConversationTitle(messages: ChatCompletionRequest['messages']): string {
  const candidate = messages.find(
    (message) =>
      message.role === 'user' &&
      !message.content.toLowerCase().includes('title for this conversation')
  )?.content;
  const words = (candidate ?? 'New conversation')
    .replace(/[*_`#>]/g, '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 7);
  return words.join(' ').replace(/[?!.,:;]+$/, '') || 'New conversation';
}

function fastTitleCompletion(
  model: string,
  messages: ChatCompletionRequest['messages']
): Record<string, unknown> {
  return {
    id: `chatcmpl-title-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: fastConversationTitle(messages) },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

function zedOpenAiRoleChunk(model: string): Uint8Array {
  // Zed's OpenAI-compatible provider cannot parse SSE comments, and its
  // low_speed_timeout fires on a 0-byte stall ("temporarily unavailable").
  // An assistant-role delta is a legal first token and resets that timer
  // before infer() waits on Moonshine.
  return new TextEncoder().encode(
    `data: ${JSON.stringify({
      id: `chatcmpl-${Date.now()}`,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        { index: 0, delta: { role: 'assistant' }, finish_reason: null },
      ],
    })}\n\n`
  );
}

function zedOpenAiKeepaliveChunk(model: string): Uint8Array {
  // Empty delta, not an SSE comment: a 90s local generate still outlasts
  // Zed's 60s low_speed_timeout unless we keep the stream from going idle.
  return new TextEncoder().encode(
    `data: ${JSON.stringify({
      id: `chatcmpl-${Date.now()}`,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta: {}, finish_reason: null }],
    })}\n\n`
  );
}

function chatCompletionToSseStream(
  data: Record<string, unknown>
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const choice = (
    data as {
      choices?: Array<{ message?: { content?: string | null } }>;
    }
  ).choices?.[0];
  const content = choice?.message?.content ?? '';
  const id = typeof data.id === 'string' ? data.id : `chatcmpl-${Date.now()}`;
  const created =
    typeof data.created === 'number'
      ? data.created
      : Math.floor(Date.now() / 1000);
  const model = typeof data.model === 'string' ? data.model : 'zedge-agentic';
  const tokens = content.match(/\s*\S+/g) ?? [content];

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [
              {
                index: 0,
                delta: { role: 'assistant' },
                finish_reason: null,
              },
            ],
          })}\n\n`
        )
      );
      for (let i = 0; i < tokens.length; i++) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              id,
              object: 'chat.completion.chunk',
              created,
              model,
                  choices: [
                    {
                      index: 0,
                      delta: { content: tokens[i] },
                      finish_reason: null,
                    },
              ],
            })}\n\n`
          )
        );
      }
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: data.usage,
          })}\n\n`
        )
      );
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
}

interface SuperinferenceRequestBody {
  model?: string;
  messages?: Array<{ role: string; content: string }>;
  models?: string[];
  strategy?: CollapseStrategy;
  timeout_ms?: number;
  temperature?: number;
  max_tokens?: number;
}

interface RecursiveRequestBody {
  prompt?: string;
  models?: string[];
  strategy?: CollapseStrategy;
  max_depth?: number;
  max_token_budget?: number;
}

interface AgentSessionRequestBody {
  workspace_path?: string;
  capabilities?: Partial<AgentCapabilities>;
}

interface AgentTurnRequestBody {
  session_id?: string;
  message?: string;
}

interface MoonshineAgentExecRequestBody {
  prompt?: string;
  workspace_path?: string;
  permission_mode?: 'ask' | 'read-only' | 'auto';
  provider?: 'sovereign' | 'codex' | 'claude';
  timeout_ms?: number;
}

interface MoonshineAgentPermissionDecisionRequestBody {
  workspace_path?: string;
  timeout_ms?: number;
}

interface MoonshineAgentVerifyRequestBody {
  formal_target?: string;
  workspace_path?: string;
  timeout_ms?: number;
}

interface MoonshinePermissionRecord {
  schema_version?: number;
  run_id: string;
  workspace_path: string;
  permission_mode: string;
  provider?: string;
  prompt: string;
  verdict: string;
  reason: string;
  requested_action: string;
  risk: string;
  formal_target?: string;
  verification_command?: string;
  status: string;
  created_at: string;
}

interface ForgeDeployRequestBody {
  project?: string;
}

interface ModelSelectionRequestBody {
  model?: string;
  reconcile?: boolean;
  timeout_ms?: number;
}

// --- Helpers ---

function describeRouteError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

function selectedMoonshineModelFromHealth(
  health: Awaited<ReturnType<typeof getLiveMoonshineRuntimeHealth>>
): string | null {
  const openAiModel = health.openAi?.model;
  if (typeof openAiModel === 'string' && openAiModel.trim().length > 0) {
    return normalizeZedgeModelId(openAiModel);
  }

  const firstModel = health.models[0]?.id;
  return firstModel ? normalizeZedgeModelId(firstModel) : null;
}

async function getModelSelectionPayload(): Promise<Record<string, unknown>> {
  const [models, runtimeHealth] = await Promise.all([
    getModels(),
    getLiveMoonshineRuntimeHealth().catch(() => null),
  ]);
  const availableModels = models.map((model) =>
    normalizeZedgeModelId(model.id)
  );
  const selectedModel = normalizeZedgeModelId(getZedgeConfig().preferredModel);
  const runningModel = runtimeHealth
    ? selectedMoonshineModelFromHealth(runtimeHealth)
    : null;
  const envOverride = process.env.ZEDGE_MOONSHINE_MODEL
    ? normalizeZedgeModelId(process.env.ZEDGE_MOONSHINE_MODEL)
    : null;
  const effectiveModel = envOverride ?? selectedModel;
  const knownModel = getKnownZedgeModel(effectiveModel);
  const modelIsLive = availableModels.includes(effectiveModel);
  const modelKnown = modelIsLive || !!knownModel;
  const modelSelectable =
    modelIsLive || isFallbackSelectableModel(effectiveModel);
  const mismatchReason =
    runningModel && runningModel !== effectiveModel
      ? `running ${runningModel}, selected ${effectiveModel}`
      : !runningModel
      ? 'Moonshine runtime model is unavailable'
      : null;

  return {
    selectedModel,
    effectiveModel,
    runningModel,
    envOverride,
    availableModels,
    modelKnown,
    modelSelectable,
    unavailableReason: modelSelectable
      ? null
      : knownModel?.unavailableReason ?? null,
    needsReconcile: mismatchReason !== null,
    mismatchReason,
  };
}

async function selectZedgeModel(
  rawModel: string,
  reconcile: boolean,
  timeoutMs: number
): Promise<{ status: number; payload: Record<string, unknown> }> {
  const model = normalizeZedgeModelId(rawModel);
  const models = await getModels({
    refresh: true,
    refreshTimeoutMs: timeoutMs,
  });
  const availableModels = models.map((entry) =>
    normalizeZedgeModelId(entry.id)
  );
  const modelIsLive = availableModels.includes(model);
  const knownModel = getKnownZedgeModel(model);
  if (!modelIsLive && !knownModel) {
    return {
      status: 400,
      payload: {
        ok: false,
        error: `unknown Zedge model '${rawModel}'`,
        model,
        availableModels,
      },
    };
  }
  if (!modelIsLive && !isFallbackSelectableModel(model)) {
    return {
      status: 409,
      payload: {
        ok: false,
        reason: 'model_unavailable',
        error:
          knownModel?.unavailableReason ??
          `Zedge model '${rawModel}' is not available`,
        model,
        availableModels,
      },
    };
  }

  const savedConfig = saveZedgeConfig({ preferredModel: model });
  const { syncZedgeProviderAccess } = await import('./zed-provider-sync.ts');
  const syncResult = syncZedgeProviderAccess(
    getCompanionPort(),
    availableModels.includes(model)
      ? availableModels
      : [model, ...availableModels],
    model
  );
  const envOverride = process.env.ZEDGE_MOONSHINE_MODEL
    ? normalizeZedgeModelId(process.env.ZEDGE_MOONSHINE_MODEL)
    : null;

  if (envOverride && envOverride !== model) {
    const statusPayload = await getModelSelectionPayload();
    return {
      status: 409,
      payload: {
        ok: false,
        reason: 'env_override',
        error: `ZEDGE_MOONSHINE_MODEL=${envOverride} overrides persisted model ${model}`,
        model,
        savedConfig,
        sync: syncResult,
        selection: statusPayload,
      },
    };
  }

  let reconcileError: string | null = null;
  if (reconcile) {
    try {
      const { ensureMoonshineRunning } = await import('./moonshine-docker.ts');
      await ensureMoonshineRunning();
    } catch (error: unknown) {
      reconcileError = error instanceof Error ? error.message : String(error);
    }
  }

  const selftest = await runInferenceSelfTest(model).catch(
    (error: unknown) => ({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      model,
    })
  );
  const selection = await getModelSelectionPayload();

  return {
    status: reconcileError ? 207 : 200,
    payload: {
      ok: reconcileError === null,
      model,
      savedConfig,
      sync: syncResult,
      reconcile: {
        attempted: reconcile,
        ok: reconcileError === null,
        error: reconcileError,
      },
      selftest,
      selection,
    },
  };
}

function deprecatedJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'X-Deprecated': 'Use /crdt/* endpoints instead',
    },
  });
}

function detectHostRuntime(): 'gnode' | 'bun' | 'node' {
  if (process.env.GNODE_RUNTIME === '1') {
    return 'gnode';
  }
  if (
    process.argv.some((arg) => arg.endsWith('/gnode.js') || arg === 'gnode')
  ) {
    return 'gnode';
  }
  if (typeof Bun !== 'undefined') {
    return 'bun';
  }
  return 'node';
}

/**
 * Build diagnostic headers from tier attempts.
 * X-Zedge-Chain: mesh:skipped(2ms);edge:timeout(15003ms);cloudrun:ok(1200ms)
 * X-Zedge-Attempts: JSON array of all attempts for detailed debugging
 */
function buildAttemptHeaders(attempts: TierAttempt[]): Record<string, string> {
  const chain = attempts
    .map((a) => {
      const detail = a.detail ? `[${a.detail.slice(0, 60)}]` : '';
      return `${a.tier}:${a.status}(${a.ms}ms)${detail}`;
    })
    .join('; ');
  return {
    'X-Zedge-Chain': chain,
    'X-Zedge-Attempts': JSON.stringify(attempts),
  };
}

function isLocalOnlyModelId(model: string): boolean {
  const normalized = model.toLowerCase();
  return (
    normalized.startsWith('wasm-local') ||
    normalized.startsWith('echo-local') ||
    normalized.startsWith('local-only') ||
    normalized === 'gnosis-local' ||
    normalized === 'tinyllama-1.1b' ||
    (normalized.includes('tinyllama') && normalized.includes('local'))
  );
}

function describeEdgeFailure(attempts: TierAttempt[]): string | null {
  const edgeAttempt = [...attempts]
    .reverse()
    .find((attempt) => attempt.tier === 'edge');
  if (!edgeAttempt) {
    return null;
  }

  if (edgeAttempt.status === 'timeout') {
    return 'timed out';
  }

  const detail = edgeAttempt.detail?.toLowerCase() ?? '';
  if (edgeAttempt.status === 'skipped' && detail.includes('circuit-open')) {
    return 'is temporarily disabled after repeated upstream failures (circuit open)';
  }

  if (
    detail.includes('no tokens') ||
    detail.includes('no data-events') ||
    detail.includes('no response body')
  ) {
    return 'returned heartbeat-only/no-token stream';
  }

  if (edgeAttempt.status === 'http_error' && edgeAttempt.detail) {
    return `returned HTTP error ${edgeAttempt.detail}`;
  }

  if (edgeAttempt.status === 'error' && edgeAttempt.detail) {
    return edgeAttempt.detail;
  }

  if (edgeAttempt.status === 'ok') {
    return 'was unavailable after stream validation';
  }

  return edgeAttempt.status;
}

function buildFallbackNotice(
  tier: string,
  requestedModel: string,
  resolvedModel: string,
  attempts: TierAttempt[]
): string | null {
  if (isLocalOnlyModelId(requestedModel)) {
    return null;
  }

  if (tier === 'wasm') {
    const edgeReason = describeEdgeFailure(attempts);
    const edgePhrase = edgeReason
      ? `Edge ${edgeReason}.`
      : 'Edge did not return a usable completion.';
    return `[zedge notice] Requested model "${requestedModel}" fell back to local WASM "${resolvedModel}". ${edgePhrase} Quality may be lower in this mode.`;
  }

  if (tier === 'echo') {
    return `[zedge notice] Requested model "${requestedModel}" failed across all tiers. Response is the local echo fallback.`;
  }

  return null;
}

function prependFallbackNoticeToContent(
  data: Record<string, unknown>,
  notice: string | null
): Record<string, unknown> {
  if (!notice) {
    return data;
  }

  const choices = (
    data as Record<string, unknown> & {
      choices?: Array<{
        index?: number;
        message?: { role?: string; content?: string };
        finish_reason?: string | null;
      }>;
    }
  ).choices;

  if (!Array.isArray(choices) || choices.length === 0) {
    return data;
  }

  const firstChoice = choices[0];
  const firstMessage = firstChoice?.message;
  if (!firstMessage || typeof firstMessage.content !== 'string') {
    return data;
  }

  if (firstMessage.content.startsWith('[zedge notice]')) {
    return data;
  }

  const nextChoices = choices.slice();
  nextChoices[0] = {
    ...firstChoice,
    message: {
      role: firstMessage.role ?? 'assistant',
      content: `${notice}\n\n${firstMessage.content}`,
    },
  };

  return {
    ...data,
    choices: nextChoices,
  };
}

function corsHeaders(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers':
        'Content-Type, Authorization, X-Zedge-Session, X-Zedge-Agentic, X-Zedge-MCP-URL, X-Zedge-Prefill-Window',
      'Access-Control-Expose-Headers': '*',
    },
  });
}

type MoonshineAgentEvent = Record<string, unknown> & {
  type?: string;
  schemaVersion?: number;
  run_id?: string;
  provider?: string;
  intent_id?: string;
  tool_name?: string;
  command?: string;
  path?: string;
  verdict?: string;
  reason?: string;
  requested_action?: string;
  risk?: string;
  status?: string;
  exit_code?: number;
  duration_ms?: number;
  formal_target?: string;
  verification_command?: string;
  content?: string;
  error?: string;
};

interface MoonshineAgentRunResult {
  ok: boolean;
  command: string;
  events: MoonshineAgentEvent[];
  metacog: MoonshineAgentEvent[];
  final?: MoonshineAgentEvent;
  error?: string;
  stderr?: string;
}

function shellQuoteForMoonshine(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

function resolveMoonshineAgentBinary(workspacePath: string): string {
  const configured = process.env.ZEDGE_MOONSHINE_BIN?.trim();
  if (configured) return configured;

  const roots = [process.env.AEON_ROOT, workspacePath, process.cwd()].filter(
    (value): value is string => Boolean(value)
  );

  for (const root of roots) {
    const candidates = [
      resolvePath(
        root,
        'open-source/gnosis/moonshine/target/release/moonshine'
      ),
      resolvePath(root, 'open-source/gnosis/moonshine/target/debug/moonshine'),
      resolvePath(root, '../gnosis/moonshine/target/release/moonshine'),
      resolvePath(root, '../gnosis/moonshine/target/debug/moonshine'),
    ];
    const found = candidates.find((candidate) => existsSync(candidate));
    if (found) return found;
  }

  return 'moonshine';
}

function parseMoonshineJsonl(stdout: string): {
  events: MoonshineAgentEvent[];
  error?: string;
} {
  const events: MoonshineAgentEvent[] = [];
  let lineNumber = 0;
  for (const rawLine of stdout.split(/\r?\n/)) {
    lineNumber += 1;
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return {
        events,
        error: `moonshine emitted malformed JSONL at line ${lineNumber}`,
      };
    }
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof (parsed as { type?: unknown }).type !== 'string' ||
      (parsed as { schemaVersion?: unknown }).schemaVersion !== 1
    ) {
      return {
        events,
        error: `moonshine emitted an invalid agent event at line ${lineNumber}`,
      };
    }
    events.push(parsed as MoonshineAgentEvent);
  }
  return { events };
}

async function runMoonshineAgentCommand(
  workspacePath: string,
  commandLine: string,
  timeoutMs: number
): Promise<MoonshineAgentRunResult> {
  const moonshine = resolveMoonshineAgentBinary(workspacePath);

  return await new Promise((resolve) => {
    const child = nodeSpawn(moonshine, ['-c', commandLine], {
      cwd: workspacePath,
      env: { ...process.env },
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (result: {
      ok: boolean;
      error?: string;
      code?: number | null;
      signal?: NodeJS.Signals | null;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const parsed = parseMoonshineJsonl(stdout);
      const events = parsed.events;
      const metacog = events.filter(
        (event) => event.type === 'metacog_verdict'
      );
      const finalEvent = [...events]
        .reverse()
        .find(
          (event) => event.type === 'final' && typeof event.content === 'string'
        );
      const errorEvent = [...events]
        .reverse()
        .find(
          (event) => event.type === 'error' && typeof event.error === 'string'
        );
      const eventError =
        typeof errorEvent?.error === 'string' ? errorEvent.error : undefined;
      const error =
        parsed.error ??
        result.error ??
        eventError ??
        (result.ok
          ? undefined
          : `moonshine exited with code ${result.code ?? 'signal'}`);
      resolve({
        ok: result.ok && !parsed.error && !eventError,
        command: `${moonshine} -c ${shellQuoteForMoonshine(commandLine)}`,
        events,
        metacog,
        ...(finalEvent !== undefined ? { final: finalEvent } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(stderr.trim() ? { stderr: stderr.trim() } : {}),
      });
    };

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish({
        ok: false,
        error: `moonshine agent timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      finish({ ok: false, error: error.message });
    });
    child.on('close', (code, signal) => {
      finish({ ok: code === 0, code, signal });
    });
  });
}

async function runMoonshineAgentExec(
  body: MoonshineAgentExecRequestBody
): Promise<MoonshineAgentRunResult> {
  const prompt = body.prompt?.trim();
  if (!prompt) {
    return {
      ok: false,
      command: '',
      events: [],
      metacog: [],
      error: 'prompt is required',
    };
  }

  const workspacePath = resolvePath(
    body.workspace_path || getWorkspaceRootPath()
  );
  const permissionMode = body.permission_mode ?? 'ask';
  const envProvider = process.env.ZEDGE_MOONSHINE_AGENT_PROVIDER?.trim();
  const provider = body.provider ?? (envProvider || 'sovereign');
  const commandLine = [
    'agent exec --json',
    '--permission-mode',
    permissionMode,
    '--provider',
    provider,
    '--cwd',
    shellQuoteForMoonshine(workspacePath),
    '--',
    shellQuoteForMoonshine(prompt),
  ].join(' ');
  const timeoutMs = Math.max(
    1_000,
    Math.min(body.timeout_ms ?? 120_000, 600_000)
  );
  return runMoonshineAgentCommand(workspacePath, commandLine, timeoutMs);
}

async function runMoonshineAgentVerify(
  body: MoonshineAgentVerifyRequestBody
): Promise<MoonshineAgentRunResult> {
  const formalTarget = body.formal_target?.trim();
  if (!formalTarget) {
    return {
      ok: false,
      command: '',
      events: [],
      metacog: [],
      error: 'formal_target is required',
    };
  }

  const workspacePath = resolvePath(
    body.workspace_path || getWorkspaceRootPath()
  );
  const commandLine = [
    'agent verify --json',
    '--cwd',
    shellQuoteForMoonshine(workspacePath),
    '--formal-target',
    shellQuoteForMoonshine(formalTarget),
  ].join(' ');
  const timeoutMs = Math.max(
    1_000,
    Math.min(body.timeout_ms ?? 120_000, 600_000)
  );
  return runMoonshineAgentCommand(workspacePath, commandLine, timeoutMs);
}

async function runMoonshineAgentProviders(
  workspacePath: string,
  timeoutMs = 30_000
): Promise<MoonshineAgentRunResult> {
  const resolvedWorkspace = resolvePath(
    workspacePath || getWorkspaceRootPath()
  );
  const boundedTimeoutMs = Math.max(1_000, Math.min(timeoutMs, 120_000));
  return runMoonshineAgentCommand(
    resolvedWorkspace,
    'agent providers --json',
    boundedTimeoutMs
  );
}

async function runMoonshineAgentRuns(
  workspacePath: string,
  limit = 20,
  timeoutMs = 30_000
): Promise<MoonshineAgentRunResult> {
  const resolvedWorkspace = resolvePath(
    workspacePath || getWorkspaceRootPath()
  );
  const boundedLimit = Math.max(1, Math.min(Math.trunc(limit), 200));
  const boundedTimeoutMs = Math.max(1_000, Math.min(timeoutMs, 120_000));
  const commandLine = [
    'agent runs --json',
    '--cwd',
    shellQuoteForMoonshine(resolvedWorkspace),
    '--limit',
    String(boundedLimit),
  ].join(' ');
  return runMoonshineAgentCommand(
    resolvedWorkspace,
    commandLine,
    boundedTimeoutMs
  );
}

async function runMoonshineAgentReplay(
  workspacePath: string,
  runId: string,
  timeoutMs = 30_000
): Promise<MoonshineAgentRunResult> {
  const resolvedWorkspace = resolvePath(
    workspacePath || getWorkspaceRootPath()
  );
  const trimmedRunId = runId.trim();
  if (!trimmedRunId) {
    return {
      ok: false,
      command: '',
      events: [],
      metacog: [],
      error: 'run_id is required',
    };
  }
  const boundedTimeoutMs = Math.max(1_000, Math.min(timeoutMs, 120_000));
  const commandLine = [
    'agent replay --json',
    '--cwd',
    shellQuoteForMoonshine(resolvedWorkspace),
    '--run-id',
    shellQuoteForMoonshine(trimmedRunId),
  ].join(' ');
  return runMoonshineAgentCommand(
    resolvedWorkspace,
    commandLine,
    boundedTimeoutMs
  );
}

async function runMoonshineAgentTools(
  workspacePath: string,
  runId: string | null,
  limit = 50,
  timeoutMs = 30_000
): Promise<MoonshineAgentRunResult> {
  const resolvedWorkspace = resolvePath(
    workspacePath || getWorkspaceRootPath()
  );
  const boundedLimit = Math.max(1, Math.min(Math.trunc(limit), 500));
  const boundedTimeoutMs = Math.max(1_000, Math.min(timeoutMs, 120_000));
  const commandLine = [
    'agent tools --json',
    '--cwd',
    shellQuoteForMoonshine(resolvedWorkspace),
    '--limit',
    String(boundedLimit),
    ...(runId ? ['--run-id', shellQuoteForMoonshine(runId)] : []),
  ].join(' ');
  return runMoonshineAgentCommand(
    resolvedWorkspace,
    commandLine,
    boundedTimeoutMs
  );
}

async function runMoonshineAgentToolDecision(
  workspacePath: string,
  runId: string,
  intentId: string,
  decision: 'approve' | 'deny',
  timeoutMs = 30_000
): Promise<MoonshineAgentRunResult> {
  const resolvedWorkspace = resolvePath(
    workspacePath || getWorkspaceRootPath()
  );
  const boundedTimeoutMs = Math.max(1_000, Math.min(timeoutMs, 120_000));
  const commandLine = [
    `agent ${decision === 'approve' ? 'approve-tool' : 'deny-tool'} --json`,
    '--cwd',
    shellQuoteForMoonshine(resolvedWorkspace),
    '--run-id',
    shellQuoteForMoonshine(runId),
    '--intent-id',
    shellQuoteForMoonshine(intentId),
  ].join(' ');
  return runMoonshineAgentCommand(
    resolvedWorkspace,
    commandLine,
    boundedTimeoutMs
  );
}

async function runMoonshineAgentResume(
  workspacePath: string,
  runId: string,
  decision: 'approve' | 'deny',
  timeoutMs = 120_000
): Promise<MoonshineAgentRunResult> {
  const resolvedWorkspace = resolvePath(
    workspacePath || getWorkspaceRootPath()
  );
  const commandLine = [
    'agent resume --json',
    '--cwd',
    shellQuoteForMoonshine(resolvedWorkspace),
    '--run-id',
    shellQuoteForMoonshine(runId),
    '--decision',
    decision,
  ].join(' ');
  const boundedTimeoutMs = Math.max(1_000, Math.min(timeoutMs, 600_000));
  return runMoonshineAgentCommand(
    resolvedWorkspace,
    commandLine,
    boundedTimeoutMs
  );
}

function listMoonshineAgentPermissions(
  workspacePath: string
): MoonshinePermissionRecord[] {
  const dir = resolvePath(workspacePath, '.moonshine', 'agent-permissions');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((entry) => entry.endsWith('.json'))
    .flatMap((entry) => {
      const filePath = resolvePath(dir, entry);
      try {
        const record = JSON.parse(
          readFileSync(filePath, 'utf8')
        ) as Partial<MoonshinePermissionRecord>;
        if (
          typeof record.run_id !== 'string' ||
          typeof record.workspace_path !== 'string' ||
          typeof record.status !== 'string'
        ) {
          return [];
        }
        return [record as MoonshinePermissionRecord];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

// --- Bridges (set during server start) ---

let forgeBridge: ForgeBridge | null = null;
let ceraBridge: CeraBridge | null = null;
let vfsBridge: VfsBridge | null = null;
let collabBridge: CollabBridge | null = null;
let kernelBridge: KernelBridge | null = null;
let capacitorBridge: CapacitorBridge | null = null;
let crdtBridge: CrdtBridge | null = null;
let ucanBridge: UcanBridge | null = null;
const agentParticipants = new Map<string, AgentParticipant>();

export function setForgeBridge(bridge: ForgeBridge): void {
  forgeBridge = bridge;
}

export function setCeraBridge(bridge: CeraBridge): void {
  ceraBridge = bridge;
}

export function setVfsBridge(bridge: VfsBridge): void {
  vfsBridge = bridge;
}

export function setCollabBridge(bridge: CollabBridge): void {
  collabBridge = bridge;
}

export function setKernelBridge(bridge: KernelBridge): void {
  kernelBridge = bridge;
}

export function setCapacitorBridge(bridge: CapacitorBridge): void {
  capacitorBridge = bridge;
}

export function setCrdtBridge(bridge: CrdtBridge): void {
  crdtBridge = bridge;
}

export function setUcanBridge(bridge: UcanBridge): void {
  ucanBridge = bridge;
}

/**
 * Safely extract JSON from a Response, handling SSE responses that
 * upstream coordinators return even when stream:false was requested.
 */
async function extractResponseData(
  resp: Response,
  fallbackModel = 'unknown'
): Promise<Record<string, unknown>> {
  const ct = resp.headers.get('content-type') ?? '';
  if (ct.includes('text/event-stream') || ct.includes('text/plain')) {
    const text = await resp.text();
    let content = '';
    let model = fallbackModel;
    let id = `chatcmpl-${Date.now()}`;
    for (const line of text.split('\n')) {
      if (!line.startsWith('data: ')) continue;
      const payload = line.slice(6).trim();
      if (payload === '[DONE]') break;
      try {
        const chunk = JSON.parse(payload);
        if (chunk.choices?.[0]?.delta?.content) {
          content += chunk.choices[0].delta.content;
        } else if (chunk.choices?.[0]?.message?.content) {
          content += chunk.choices[0].message.content;
        }
        if (chunk.model) model = chunk.model;
        if (chunk.id) id = chunk.id;
      } catch {
        // Skip non-JSON payloads like {"status":"ready"}
      }
    }
    return {
      id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
  }
  return await resp.json();
}

// --- Request Handler ---

export async function handleWebRequest(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  // Request logging
  if (path !== '/health') {
    // console.log(`[zedge:http] ${req.method} ${path}`);
  }

  // CORS preflight
  if (req.method === 'OPTIONS') {
    return corsHeaders();
  }

  // ==================== Health ====================

  if (path === '/health' && req.method === 'GET') {
    const config = getZedgeConfig();
    const pool = getPoolStatus();
    const mesh = getMeshStatus();
    const moonshineModels = (
      await getModels({
        refresh: true,
        refreshTimeoutMs: 500,
      })
    ).map((model) => model.id);
    return jsonResponse({
      status: 'ok',
      version: '2.0.0',
      port: config.port,
      preferredModel: config.preferredModel,
      runtime: {
        hostRuntime: detectHostRuntime(),
        processId: process.pid,
      },
      computePool: {
        joined: pool.joined,
        tokensEarned: pool.tokensEarned,
        requestsServed: pool.requestsServed,
      },
      mesh: {
        running: mesh.running,
        nodeId: mesh.nodeId,
        peerCount: mesh.peers.length,
        totalModels: mesh.totalCapacity.models.length,
        totalCores: mesh.totalCapacity.totalCores,
        totalMemoryMb: mesh.totalCapacity.totalMemoryMb,
      },
      inference: {
        tiers: ['moonshine', 'echo'],
        moonshineAvailable: moonshineModels.length > 0,
        moonshineModels,
        meshAvailable: mesh.running && mesh.peers.length > 0,
        edgeAvailable: false,
        cloudRunDirect: false,
        wasmLocal: false,
        localRuntime: {
          pid: process.pid,
          chatStatus: 'disabled',
          chatModel: config.preferredModel,
          embeddingModel: aetherLocalRuntime.localEmbeddingModelId,
          activity: getOwnedCompanionActivity(process.pid),
        },
      },
      babelfish: {
        enabled: config.babelfish.enabled,
        ambientSuggestions: config.babelfish.ambientSuggestions,
        defaultHumanLanguage: config.babelfish.defaultHumanLanguage,
        requirePreviewForInPlaceRewrite:
          config.babelfish.requirePreviewForInPlaceRewrite,
      },
      ghostwriter: {
        crdt: crdtBridge?.getStatus() ?? null,
        ucan: ucanBridge?.getStatus() ?? null,
      },
    });
  }

  // ==================== Logs & Lifecycle ====================

  if (path === '/logs' && req.method === 'GET') {
    const count = parseInt(url.searchParams.get('n') ?? '100', 10);
    const lines = getRecentLogs(count);
    return jsonResponse({ lines, count: lines.length });
  }

  if (path === '/logs' && req.method === 'DELETE') {
    clearLogs();
    return jsonResponse({ status: 'cleared' });
  }

  if (path === '/fim/stats' && req.method === 'GET') {
    return jsonResponse(fimCache.getStats());
  }

  if (path === '/feedback' && req.method === 'GET') {
    const count = parseInt(url.searchParams.get('n') ?? '20', 10);
    const entries = getRecentFeedback(count);
    return jsonResponse({ entries, count: entries.length });
  }

  if (path === '/feedback' && req.method === 'POST') {
    const body = (await req.json()) as {
      rating?: number;
      model?: string;
      comment?: string;
      source?: string;
    };
    const rating = body.rating;

    if (
      typeof rating !== 'number' ||
      !Number.isInteger(rating) ||
      rating < 1 ||
      rating > 5
    ) {
      return jsonResponse(
        { error: 'rating must be an integer between 1 and 5' },
        400
      );
    }

    if (
      body.comment !== undefined &&
      (typeof body.comment !== 'string' || body.comment.trim().length === 0)
    ) {
      return jsonResponse({ error: 'comment must be a non-empty string' }, 400);
    }

    const entry = recordFeedback({
      rating,
      model:
        typeof body.model === 'string' && body.model.trim().length > 0
          ? body.model.trim()
          : undefined,
      comment:
        typeof body.comment === 'string' && body.comment.trim().length > 0
          ? body.comment.trim()
          : undefined,
      source:
        typeof body.source === 'string' && body.source.trim().length > 0
          ? body.source.trim()
          : 'zedge-companion',
    });

    return jsonResponse({ status: 'recorded', entry });
  }

  if (path === '/restart' && req.method === 'POST') {
    // Respond first, then exit — the context server runner will restart us
    setTimeout(() => process.exit(0), 100);
    return jsonResponse({ status: 'restarting' });
  }

  // ==================== Admin (aeon-cli proxy) ====================

  if (path === '/edgework/commands' && req.method === 'GET') {
    return jsonResponse({
      commands: [
        {
          name: 'emotions',
          description: 'Analyze emotions in text',
          args: '[text]',
        },
        {
          name: 'sentiment',
          description: 'Analyze sentiment in text',
          args: '[text]',
        },
        {
          name: 'entities',
          description: 'Extract entities from text',
          args: '[text]',
        },
        {
          name: 'embed',
          description: 'Generate embeddings',
          args: '[text]',
          options: '--model small|base|large',
        },
        {
          name: 'language',
          description: 'Detect language of text',
          args: '[text]',
        },
        {
          name: 'summarize',
          description: 'Summarize text',
          args: '[text]',
          options: '--style concise|detailed|bullets',
        },
        { name: 'health', description: 'Check API health' },
        { name: 'status', description: 'Auth and API status' },
        { name: 'whoami', description: 'Show current identity' },
        { name: 'dashboard', description: 'Account overview' },
        { name: 'usage', description: 'Usage stats' },
        { name: 'limits', description: 'Rate limits' },
        { name: 'pricing', description: 'View pricing' },
        { name: 'keys list', description: 'List API keys' },
        {
          name: 'workflows --list',
          description: 'List available AI workflows',
        },
        {
          name: 'workflows',
          description: 'Install AI workflow templates',
          args: '[names...]',
        },
        { name: 'setup', description: 'Configure MCP server and AI files' },
        { name: 'test', description: 'Test integration' },
      ],
    });
  }

  if (path === '/scaffold/templates' && req.method === 'GET') {
    return jsonResponse({
      templates: [
        {
          name: 'site',
          description: 'Aeon Foundation site (SSR, routing, design tokens)',
          cmd: 'edgework-node deploy scaffold site',
        },
        {
          name: 'app',
          description: 'Full-stack Aeon app (site + API + auth)',
          cmd: 'edgework-node deploy scaffold app',
        },
        {
          name: 'worker',
          description: 'Edge worker (CF Workers / Bun)',
          cmd: 'edgework-node deploy scaffold worker',
        },
        {
          name: 'mcp',
          description: 'MCP server (Model Context Protocol)',
          cmd: 'edgework-node deploy scaffold mcp',
        },
        {
          name: 'agent',
          description: 'AI agent template (tool use + memory)',
          cmd: 'edgework-node deploy scaffold agent',
        },
        {
          name: 'extension',
          description: 'Zed editor extension',
          cmd: 'edgework-node deploy scaffold extension',
        },
        {
          name: 'gnosis',
          description: 'Gnosis topological graph project',
          cmd: 'edgework-node deploy scaffold gnosis',
        },
      ],
    });
  }

  if (path === '/scaffold/create' && req.method === 'POST') {
    const body = (await req.json()) as {
      template?: string;
      name?: string;
      targetDir?: string;
    };
    if (!body.template)
      return jsonResponse({ error: 'template is required' }, 400);
    if (!body.name) return jsonResponse({ error: 'name is required' }, 400);

    const targetDir = body.targetDir || body.name;
    try {
      const { output, exitCode } = await execShell(
        `pnpm exec edgework-node deploy scaffold ${body.template} ${targetDir} --preset all --install 2>&1`,
        { cwd: process.env.AEON_ROOT || process.cwd(), timeout: 60_000 }
      );
      return jsonResponse({
        template: body.template,
        name: body.name,
        targetDir,
        exitCode,
        output,
      });
    } catch (err) {
      return jsonResponse(
        {
          template: body.template,
          exitCode: 1,
          output: err instanceof Error ? err.message : 'scaffold failed',
        },
        500
      );
    }
  }

  // ==================== Gnot ====================

  if (path === '/gnot/files' && req.method === 'GET') {
    try {
      const { listWorkspaceGnotFiles } = await import('./gnot-bridge.ts');
      return jsonResponse({
        workspaceRoot: process.env.AEON_ROOT || process.cwd(),
        files: listWorkspaceGnotFiles(),
      });
    } catch (err) {
      return jsonResponse(
        {
          error:
            err instanceof Error ? err.message : 'Could not inspect gnot files',
        },
        500
      );
    }
  }

  if (path === '/gnot/command' && req.method === 'POST') {
    try {
      const body = (await req.json()) as {
        action?: string;
        filePath?: string;
        sourceText?: string;
        app?: string;
        environment?: string;
        env?: Record<string, string>;
        timeoutMs?: number;
        write?: boolean;
      };
      if (!body.action) {
        return jsonResponse({ error: 'action is required' }, 400);
      }

      const { handleGnotCommand } = await import('./gnot-bridge.ts');
      return jsonResponse(
        await handleGnotCommand({
          action: body.action as
            | 'files'
            | 'format'
            | 'lint'
            | 'doctor'
            | 'next'
            | 'status',
          filePath: body.filePath,
          sourceText: body.sourceText,
          app: body.app,
          environment: body.environment,
          env: body.env,
          timeoutMs: body.timeoutMs,
          write: body.write,
        })
      );
    } catch (err) {
      return jsonResponse(
        {
          error: err instanceof Error ? err.message : 'Gnot command failed',
        },
        400
      );
    }
  }

  // ==================== Code Index ====================

  if (path === '/code-index/search' && req.method === 'POST') {
    const { codeIndex } = await import('./code-index.ts');
    const body = (await req.json()) as { query?: string; topK?: number };
    if (!body.query) return jsonResponse({ error: 'query is required' }, 400);
    const results = await codeIndex.search(body.query, body.topK ?? 5);
    return jsonResponse({
      results: results.map((r) => ({
        filePath: r.block.relativePath,
        startLine: r.block.startLine,
        endLine: r.block.endLine,
        content: r.block.content,
        language: r.block.language,
        kind: r.block.kind,
        score: r.score,
      })),
    });
  }

  if (path === '/code-index/related' && req.method === 'GET') {
    const { codeIndex } = await import('./code-index.ts');
    const filePath = url.searchParams.get('file');
    if (!filePath)
      return jsonResponse({ error: 'file query param is required' }, 400);
    const results = await codeIndex.getRelatedContext(filePath, 5);
    return jsonResponse({
      results: results.map((r) => ({
        filePath: r.block.relativePath,
        startLine: r.block.startLine,
        endLine: r.block.endLine,
        content: r.block.content,
        language: r.block.language,
        kind: r.block.kind,
        score: r.score,
      })),
    });
  }

  if (path === '/code-index/stats' && req.method === 'GET') {
    const { codeIndex } = await import('./code-index.ts');
    return jsonResponse(codeIndex.getStats());
  }

  // ==================== Gnosis ====================

  const babelfishResponse = await handleBabelfishRequest(req);
  if (babelfishResponse) {
    return babelfishResponse;
  }

  if (path === '/gnosis/eval' && req.method === 'POST') {
    try {
      const body = (await req.json()) as { code?: string };
      if (!body.code) return jsonResponse({ error: 'code is required' }, 400);

      const { BettyCompiler } = await ensureGnosisModules();
      const compiler = new BettyCompiler();
      const result = compiler.parse(body.code);

      return jsonResponse({
        output: result.output,
        b1: result.b1,
        buleyMeasure: result.buleyMeasure,
        diagnostics: result.diagnostics,
        logs: compiler.getLogs(),
      });
    } catch (err) {
      return jsonResponse(
        {
          error:
            err instanceof Error ? err.message : 'Gnosis evaluation failed',
        },
        500
      );
    }
  }

  // ==================== Gnosis TS Check ====================

  if (path === '/gnosis/ts-check' && req.method === 'POST') {
    try {
      const body = (await req.json()) as {
        sourceText?: string;
        filePath?: string;
        maxBuley?: number;
        target?: string;
        exportName?: string;
      };
      if (!body.sourceText)
        return jsonResponse({ error: 'sourceText is required' }, 400);
      const filePath = body.filePath ?? 'inline.ts';
      const { checkTypeScriptWithGnosis } = await ensureGnosisModules();
      const result = await checkTypeScriptWithGnosis(
        body.sourceText,
        filePath,
        {
          maxBuley: body.maxBuley,
          target: body.target as unknown,
          exportName: body.exportName,
        }
      );
      return jsonResponse(result);
    } catch (err) {
      return jsonResponse(
        {
          error: err instanceof Error ? err.message : 'TS check failed',
          ok: false,
          diagnostics: [],
          skipped: true,
        },
        200
      );
    }
  }

  if (path === '/gnosis/topology-graph' && req.method === 'POST') {
    try {
      const body = (await req.json()) as {
        sourceText?: string;
        filePath?: string;
        exportName?: string;
      };
      if (!body.sourceText)
        return jsonResponse({ error: 'sourceText is required' }, 400);
      const filePath2 = body.filePath ?? 'inline.ts';
      const gnosis2 = await ensureGnosisModules();
      const result = await gnosis2.checkTypeScriptWithGnosis(
        body.sourceText,
        filePath2,
        {
          exportName: body.exportName,
        }
      );
      return jsonResponse({
        nodes: result.topology.nodes,
        edges: result.topology.edges,
        metrics: result.metrics,
      });
    } catch (err) {
      return jsonResponse(
        {
          error: err instanceof Error ? err.message : 'Topology graph failed',
          nodes: [],
          edges: [],
          metrics: null,
        },
        200
      );
    }
  }

  if (path === '/gnosis/autofix' && req.method === 'POST') {
    try {
      const body = (await req.json()) as {
        sourceText?: string;
        filePath?: string;
      };
      if (!body.sourceText)
        return jsonResponse({ error: 'sourceText is required' }, 400);
      const filePath3 = body.filePath ?? 'inline.ts';
      const gnosis3 = await ensureGnosisModules();
      const result = await gnosis3.checkTypeScriptWithGnosis(
        body.sourceText,
        filePath3
      );
      const suggestions = gnosis3.generateAutofixSuggestions(
        result,
        body.sourceText
      );
      return jsonResponse({
        diagnostics: result.diagnostics,
        suggestions,
        metrics: result.metrics,
      });
    } catch (err) {
      return jsonResponse(
        {
          error: err instanceof Error ? err.message : 'Autofix failed',
          suggestions: [],
        },
        200
      );
    }
  }

  if (path === '/gnosis/viz' && req.method === 'GET') {
    const { default: serveGnosisViz } = await import('./gnosis-viz.ts');
    return serveGnosisViz(url);
  }

  if (path === '/gnosis/viz/events' && req.method === 'GET') {
    // SSE endpoint for live topology updates via file watcher
    let heartbeatInterval: ReturnType<typeof setInterval> | null = null;
    const stream = new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode('data: {"type":"connected"}\n\n'));
        gnosisSseClients.add(controller);

        heartbeatInterval = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(': heartbeat\n\n'));
          } catch {
            if (heartbeatInterval) clearInterval(heartbeatInterval);
            gnosisSseClients.delete(controller);
          }
        }, 15_000);
      },
      cancel(controller) {
        if (heartbeatInterval) clearInterval(heartbeatInterval);
        gnosisSseClients.delete(
          controller as unknown as ReadableStreamDefaultController
        );
      },
    });
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  if (path === '/gnosis/watcher/stats' && req.method === 'GET') {
    return jsonResponse({
      watcher: _gnosisWatcher?.getStats?.() ?? { status: 'not-initialized' },
      checker: { status: 'not-initialized' },
      sseClients: gnosisSseClients.size,
    });
  }

  if (path === '/edgework/exec' && req.method === 'POST') {
    const body = (await req.json()) as { command?: string };
    if (!body.command)
      return jsonResponse({ error: 'command is required' }, 400);

    const cmd = body.command.trim();
    // Only allow edgework CLI commands
    if (!cmd.startsWith('edgework ')) {
      return jsonResponse(
        { error: 'Only edgework CLI commands are allowed' },
        403
      );
    }

    try {
      const { output, exitCode } = await execShell(
        `pnpm exec ${cmd} --json 2>&1`,
        { cwd: process.env.AEON_ROOT || process.cwd(), timeout: 30_000 }
      );
      return jsonResponse({ command: cmd, exitCode, output });
    } catch (err) {
      return jsonResponse(
        {
          command: cmd,
          exitCode: 1,
          output: err instanceof Error ? err.message : 'exec failed',
        },
        500
      );
    }
  }

  if (path === '/admin/commands' && req.method === 'GET') {
    return jsonResponse({
      commands: [
        {
          name: 'doctor',
          description: 'Runtime, scripts, and MCP health diagnostics',
          risk: 'read',
        },
        {
          name: 'ops status',
          description: 'Operator health snapshot',
          risk: 'read',
        },
        {
          name: 'ops logs',
          description: 'Monitor and log scripts',
          risk: 'read',
        },
        {
          name: 'ops costs',
          description: 'Cost and spend surface summary',
          risk: 'read',
        },
        {
          name: 'ops services',
          description: 'Service inventory',
          risk: 'read',
        },
        {
          name: 'ops cloudrun status',
          description: 'Cloud Run service status',
          risk: 'read',
        },
        {
          name: 'ops cloudrun logs',
          description: 'Cloud Run service logs',
          risk: 'read',
        },
        {
          name: 'ops edge health',
          description: 'Edge health check',
          risk: 'read',
        },
        {
          name: 'fleet status',
          description: 'Fleet status snapshot',
          risk: 'read',
        },
        {
          name: 'fleet health',
          description: 'Fleet health checks',
          risk: 'read',
        },
        {
          name: 'fleet sessions',
          description: 'Fleet session capacity and usage',
          risk: 'read',
        },
        { name: 'fleet logs', description: 'Tail fleet logs', risk: 'read' },
        {
          name: 'mcp list',
          description: 'List MCP catalog entries',
          risk: 'read',
        },
        {
          name: 'mcp doctor',
          description: 'Inspect MCP catalog health',
          risk: 'read',
        },
        {
          name: 'ai diagnose',
          description: 'Scripts, targets, and MCP context diagnostics',
          risk: 'read',
        },
        {
          name: 'ai runbook',
          description: 'Curated runbook command sequences',
          risk: 'read',
        },
        {
          name: 'workflow list',
          description: 'List available workflows',
          risk: 'read',
        },
      ],
    });
  }

  if (path === '/admin/exec' && req.method === 'POST') {
    const body = (await req.json()) as { command?: string };
    if (!body.command)
      return jsonResponse({ error: 'command is required' }, 400);

    // Only allow aeon CLI commands
    const cmd = body.command.trim();
    if (!cmd.startsWith('aeon ')) {
      return jsonResponse({ error: 'Only aeon CLI commands are allowed' }, 403);
    }

    try {
      const { output, exitCode } = await execShell(
        `pnpm exec ${cmd} --json 2>&1`,
        { cwd: process.env.AEON_ROOT || process.cwd(), timeout: 30_000 }
      );
      return jsonResponse({ command: cmd, exitCode, output });
    } catch (err) {
      return jsonResponse(
        {
          command: cmd,
          exitCode: 1,
          output: err instanceof Error ? err.message : 'exec failed',
        },
        500
      );
    }
  }

  // ==================== Local MCP + Agent Tools ====================

  if (path === '/mcp' && req.method === 'POST') {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ error: 'invalid JSON-RPC payload' }, 400);
    }
    const { handleLocalMcpJsonRpc } = await import('./local-mcp.ts');
    const response = await handleLocalMcpJsonRpc(body as JsonRpcRequest);
    return jsonResponse(response ?? { ok: true });
  }

  if (path === '/tools/preflight' && req.method === 'GET') {
    const { preflightLocalTools } = await import('./local-mcp.ts');
    return jsonResponse(
      await preflightLocalTools({
        forceRefresh: url.searchParams.get('refresh') === '1',
      })
    );
  }

  // ==================== Python Type Server (TSP) ====================

  if (path === '/tsp/status' && req.method === 'GET') {
    const { getPythonTypeServerStatus } = await import('./tsp.ts');
    return jsonResponse(getPythonTypeServerStatus());
  }

  if (path === '/tsp/type' && req.method === 'POST') {
    try {
      const body = (await req.json()) as {
        file_path?: string;
        filePath?: string;
        path?: string;
        line?: number;
        character?: number;
        endLine?: number;
        endCharacter?: number;
        kind?: string;
        verbose?: boolean;
      };
      const filePath = body.file_path ?? body.filePath ?? body.path;
      if (!filePath) {
        return jsonResponse({ error: 'file_path is required' }, 400);
      }
      if (typeof body.line !== 'number' || typeof body.character !== 'number') {
        return jsonResponse(
          { error: 'line and character are required (zero-based)' },
          400
        );
      }
      const kind =
        body.kind === undefined
          ? 'computed'
          : body.kind === 'computed' ||
              body.kind === 'declared' ||
              body.kind === 'expected'
            ? body.kind
            : null;
      if (kind === null) {
        return jsonResponse(
          { error: 'kind must be computed, declared or expected' },
          400
        );
      }
      const { queryPythonType } = await import('./tsp.ts');
      const workspaceRoot = getWorkspaceRootPath();
      const query: {
        workspaceRoot: string;
        filePath: string;
        line: number;
        character: number;
        kind: 'computed' | 'declared' | 'expected';
        endLine?: number;
        endCharacter?: number;
      } = {
        workspaceRoot,
        filePath: resolvePath(workspaceRoot, filePath),
        line: body.line,
        character: body.character,
        kind,
      };
      if (typeof body.endLine === 'number') query.endLine = body.endLine;
      if (typeof body.endCharacter === 'number') {
        query.endCharacter = body.endCharacter;
      }
      const result = await queryPythonType(query);
      if (body.verbose === true) {
        return jsonResponse(result);
      }
      const { raw: _raw, ...projected } = result;
      void _raw;
      return jsonResponse(projected);
    } catch (error) {
      return jsonResponse({ error: describeRouteError(error) }, 502);
    }
  }

  if (path === '/tsp/search-paths' && req.method === 'GET') {
    const filePath = url.searchParams.get('file_path') ?? url.searchParams.get('path');
    if (!filePath) {
      return jsonResponse({ error: 'file_path is required' }, 400);
    }
    try {
      const { queryPythonSearchPaths } = await import('./tsp.ts');
      const workspaceRoot = getWorkspaceRootPath();
      return jsonResponse(
        await queryPythonSearchPaths({
          workspaceRoot,
          filePath: resolvePath(workspaceRoot, filePath),
        })
      );
    } catch (error) {
      return jsonResponse({ error: describeRouteError(error) }, 502);
    }
  }

  if (path === '/tsp/resolve-import' && req.method === 'POST') {
    try {
      const body = (await req.json()) as {
        file_path?: string;
        filePath?: string;
        path?: string;
        module?: string;
      };
      const filePath = body.file_path ?? body.filePath ?? body.path;
      const moduleName = body.module;
      if (!filePath || !moduleName) {
        return jsonResponse({ error: 'file_path and module are required' }, 400);
      }
      const { resolvePythonImport } = await import('./tsp.ts');
      const workspaceRoot = getWorkspaceRootPath();
      return jsonResponse(
        await resolvePythonImport({
          workspaceRoot,
          filePath: resolvePath(workspaceRoot, filePath),
          module: moduleName,
        })
      );
    } catch (error) {
      return jsonResponse({ error: describeRouteError(error) }, 502);
    }
  }

  if (path === '/edit/range/preview' && req.method === 'POST') {
    try {
      const body = (await req.json()) as {
        file_path?: string;
        filePath?: string;
        range?: unknown;
        replacement_text?: string;
        replacementText?: string;
        replacement?: string;
        search?: string;
        replace?: string;
      };
      const filePath = body.file_path ?? body.filePath;
      if (!filePath)
        return jsonResponse({ error: 'file_path is required' }, 400);
      const { createRangeEditPreview, createSearchReplacePreview } =
        await import('./edit-preview.ts');
      const preview =
        body.search !== undefined
          ? createSearchReplacePreview({
              filePath,
              search: body.search,
              replacementText:
                body.replace ?? body.replacement ?? body.replacement_text ?? '',
            })
          : (() => {
              if (!body.range) {
                throw new Error('range is required unless search is provided');
              }
              return createRangeEditPreview({
                filePath,
                range: body.range as EditRange,
                replacementText:
                  body.replacementText ??
                  body.replacement_text ??
                  body.replacement ??
                  '',
              });
            })();
      return jsonResponse(preview);
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : String(err) },
        400
      );
    }
  }

  if (path === '/edit/range/apply' && req.method === 'POST') {
    try {
      const body = (await req.json()) as {
        previewId?: string;
        preview_id?: string;
      };
      const previewId = body.previewId ?? body.preview_id;
      if (!previewId)
        return jsonResponse({ error: 'previewId is required' }, 400);
      const { applyEditPreview } = await import('./edit-preview.ts');
      return jsonResponse({
        applied: true,
        preview: applyEditPreview(previewId),
      });
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : String(err) },
        409
      );
    }
  }

  // ==================== OpenAI-Compatible API ====================

  // Local TTS host playback relay. Kept separate from chat completions so
  // speech playback cannot perturb Zed's SSE token path.
  if (path === '/tts/status' && req.method === 'GET') {
    return jsonResponse(getTtsRelayStatus());
  }

  if (path === '/tts/voices' && req.method === 'GET') {
    return jsonResponse(listTtsVoices());
  }

  if (path === '/tts/config' && req.method === 'POST') {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ ok: false, error: 'invalid JSON' }, 400);
    }

    const { status, result } = configureTtsRelay(body);
    return jsonResponse(result, status);
  }

  if (path === '/tts/speak' && req.method === 'POST') {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ ok: false, error: 'invalid JSON' }, 400);
    }

    const { status, result } = await handleTtsSpeakRequest(body);
    return jsonResponse(result, status);
  }

  if (path === '/tts/preview' && req.method === 'POST') {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ ok: false, error: 'invalid JSON' }, 400);
    }

    const { status, result } = await handleTtsPreviewRequest(body);
    return jsonResponse(result, status);
  }

  // Voice mode front-end relay. Voice mode is a prompt modality, not a second
  // agent: transcripts enter the normal prompt pipeline and the normal reply is
  // spoken. Every response reports the tier that served it.
  if (path === '/voice/status' && req.method === 'GET') {
    return jsonResponse(handleVoiceStatusRequest());
  }

  if (path === '/voice/capabilities' && req.method === 'GET') {
    return jsonResponse(handleVoiceCapabilitiesRequest());
  }

  if (path === '/voice/config' && req.method === 'POST') {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ ok: false, error: 'invalid JSON' }, 400);
    }

    const { status, result } = handleVoiceConfigRequest(body);
    return jsonResponse(result, status);
  }

  if (path === '/voice/listen' && req.method === 'POST') {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ ok: false, error: 'invalid JSON' }, 400);
    }

    const { status, result } = await handleVoiceListenRequest(body);
    return jsonResponse(result, status);
  }

  if (path === '/voice/say' && req.method === 'POST') {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ ok: false, error: 'invalid JSON' }, 400);
    }

    const { status, result } = await handleVoiceSayRequest(body);
    return jsonResponse(result, status);
  }

  if (path === '/prefill/windows' && req.method === 'POST') {
    return await handlePrefillWindowRequest(path, req);
  }

  if (path.startsWith('/prefill/windows/') && req.method === 'GET') {
    return await handlePrefillWindowRequest(path, req);
  }

  if (path.startsWith('/prefill/windows/') && req.method === 'PATCH') {
    return await handlePrefillWindowRequest(path, req);
  }

  if (path.startsWith('/prefill/windows/') && req.method === 'DELETE') {
    return await handlePrefillWindowRequest(path, req);
  }

  if (path === '/moonshine/cache' && req.method === 'GET') {
    return jsonResponse(await getMoonshineCacheStatus());
  }

  if (path === '/moonshine/cache/clear' && req.method === 'POST') {
    const body = (await req.json().catch(() => ({}))) as {
      kinds?: unknown;
      scope?: unknown;
    };
    const rawKinds = Array.isArray(body.kinds)
      ? body.kinds
      : typeof body.scope === 'string'
      ? body.scope.split(',')
      : ['amplituhedron'];
    const kinds = rawKinds
      .map((kind) => String(kind).trim().toLowerCase())
      .filter(
        (kind): kind is 'amplituhedron' | 'memo' =>
          kind === 'amplituhedron' || kind === 'memo'
      );
    if (kinds.length === 0) {
      return jsonResponse(
        {
          error:
            'No valid cache kinds requested. Use amplituhedron, memo, or both.',
        },
        400
      );
    }
    return jsonResponse(await clearMoonshineCaches({ kinds }));
  }

  // Speculative Moonshine typeahead: prefill/capture the prompt without
  // committing visible assistant output. Zed can cancel the HTTP request as
  // the editor state changes; completed runs leave the amplituhedron cache hot.
  if (path === '/v1/chat/completions/prewarm' && req.method === 'POST') {
    const body = (await req.json()) as ChatRequestBody & { wait?: boolean };
    const model = body.model ?? getZedgeConfig().preferredModel;
    const rawMessages = (body.messages ?? []) as Array<{
      role: string;
      content: unknown;
    }>;
    const messages = rawMessages.map((msg) => {
      if (Array.isArray(msg.content)) {
        const text = msg.content
          .filter((p: { type?: string }) => p.type === 'text')
          .map((p: { text?: string }) => p.text ?? '')
          .join('\n\n');
        return { role: msg.role, content: text };
      }
      return { role: msg.role, content: String(msg.content ?? '') };
    }) as ChatCompletionRequest['messages'];
    const request: ChatCompletionRequest = {
      model,
      messages,
      stream: false,
      temperature: body.temperature,
      max_tokens: 0,
      top_p: body.top_p,
    };

    if (body.wait === true) {
      const response = await prewarmMoonshinePrompt(request, req.signal);
      return jsonResponse(
        {
          ok: response.ok,
          status: response.status,
          mode: 'moonshine-typeahead-prewarm',
        },
        response.ok ? 200 : 502
      );
    }

    const controller = new AbortController();
    req.signal.addEventListener('abort', () => controller.abort(), {
      once: true,
    });
    void prewarmMoonshinePrompt(request, controller.signal).catch((error) => {
      appendInferenceDiagnostic(
        `[moonshine:typeahead] prewarm failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    });
    return jsonResponse(
      { ok: true, status: 'queued', mode: 'moonshine-typeahead-prewarm' },
      202
    );
  }

  // Chat completions
  if (path === '/v1/chat/completions' && req.method === 'POST') {
    const body = (await req.json()) as ChatRequestBody;
    const prefillWindowId = extractPrefillWindowId(req.headers, body);
    const model = body.model ?? getZedgeConfig().preferredModel;
    const rawMessages = (body.messages ?? []) as Array<{
      role: string;
      content: unknown;
    }>;

    // Zed's OpenAI-compatible provider sends content as an array of
    // content parts: [{type:"text", text:"..."}]. Normalize to plain
    // strings so coordinators (which expect OpenAI string format) don't choke.
    let messages = rawMessages.map((msg) => {
      if (Array.isArray(msg.content)) {
        const text = msg.content
          .filter((p: { type?: string }) => p.type === 'text')
          .map((p: { text?: string }) => p.text ?? '')
          .join('\n\n');
        return { role: msg.role, content: text };
      }
      return { role: msg.role, content: String(msg.content ?? '') };
    }) as ChatCompletionRequest['messages'];

    // Zed requests a title after the answer has already completed. Sending
    // that tiny metadata task through a cold model made the finished chat
    // appear to hang for tens of seconds, so derive it locally and terminate
    // the protocol immediately.
    if (isTitleGenerationRequest(body)) {
      const completion = fastTitleCompletion(model, messages);
      appendInferenceDiagnostic('[chat-route] local-title-completion');
      if (shouldStreamChatCompletion(body.stream, req.headers.get('accept'))) {
        return new Response(chatCompletionToSseStream(completion), {
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'Access-Control-Allow-Origin': '*',
            'X-Zedge-Tier': 'local-title',
          },
        });
      }
      return jsonResponse(completion);
    }

    // --- Auto-attach codebase context ---
    // Extract the last user message, search the semantic code index, and
    // inject the top relevant blocks as additional context. This makes every
    // chat message codebase-aware without requiring explicit @-references.
    if (!shouldSkipHeavySystemContext(model)) {
      try {
        const lastUserMsg = [...messages]
          .reverse()
          .find((m) => m.role === 'user');
        if (lastUserMsg && lastUserMsg.content.length > 10) {
          const { codeIndex } = await import('./code-index.ts');
          const stats = codeIndex.getStats();
          if (stats.indexedBlocks > 0) {
            const results = await codeIndex.search(lastUserMsg.content, 5);
            if (results.length > 0) {
              const contextBlocks = results
                .filter((r) => r.score > 0.3)
                .map(
                  (r) =>
                    `--- ${r.block.relativePath}:${r.block.startLine}-${r.block.endLine} (${r.block.kind}) ---\n${r.block.content}`
                )
                .join('\n\n');
              if (contextBlocks.length > 0) {
                // Append context to the system message, or create one.
                const systemIdx = messages.findIndex(
                  (m) => m.role === 'system'
                );
                const contextSuffix = `\n\n<codebase_context>\n${contextBlocks}\n</codebase_context>`;
                if (systemIdx >= 0) {
                  messages[systemIdx] = {
                    ...messages[systemIdx],
                    content: messages[systemIdx].content + contextSuffix,
                  };
                } else {
                  messages.unshift({
                    role: 'system',
                    content: `You are a coding assistant with access to the user's codebase.${contextSuffix}`,
                  });
                }
              }
            }
          }
        }
      } catch {
        // Code index may not be initialized yet -- proceed without context
      }
    }
    messages = applyConversationPromptBudget(
      model,
      applySystemPromptBudget(model, messages)
    ) as ChatCompletionRequest['messages'];

    const request: ChatCompletionRequest = requestWithPrefillWindow(
      {
        model,
        messages,
        stream: shouldStreamChatCompletion(
          body.stream,
          req.headers.get('accept')
        ),
        temperature: body.temperature,
        max_tokens: body.max_tokens,
        top_p: body.top_p,
        ...(body.disable_thinking !== undefined
          ? { disable_thinking: body.disable_thinking }
          : {}),
        ...(body.thinking_budget_mode
          ? { thinking_budget_mode: body.thinking_budget_mode }
          : {}),
        ...(body.think_budget !== undefined
          ? { think_budget: body.think_budget }
          : {}),
        ...(body.tools ? { tools: body.tools } : {}),
        ...(body.tool_choice !== undefined
          ? { tool_choice: body.tool_choice }
          : {}),
      },
      prefillWindowId
    );

    const useCompanionAgentic = shouldUseCompanionAgentic(req, body);
    appendInferenceDiagnostic(
      summarizeChatRouting(req, body, useCompanionAgentic)
    );

    if (useCompanionAgentic) {
      // Fast deterministic path: a math/wiki question that Ken can settle is
      // answered before the tool-loop orchestrator or any LLM sees the 60+
      // Agent Panel tool definitions. A confession returns null and the normal
      // agentic path continues.
      const kenFast = await tryKenDirect(request);
      if (kenFast) {
        const headers = new Headers(kenFast.response.headers);
        for (const [key, value] of Object.entries({
          'Access-Control-Allow-Origin': '*',
          ...(kenFast.upstreamHeaders ?? {}),
          ...buildAttemptHeaders(kenFast.attempts),
        })) {
          headers.set(key, value);
        }
        return new Response(kenFast.response.body, {
          status: kenFast.response.status,
          headers,
        });
      }
      if (request.stream) {
        // RWKV-7 Mini cannot execute the supplied tool surface, but it can
        // stream ordinary text. Keep the small-model guard and bypass the
        // buffered agentic orchestrator so prefill and token deltas reach Zed
        // as they arrive.
        if (request.model === 'rwkv7-mini') {
          const streamed = await infer(request);
          if (streamed.response.ok && streamed.response.body) {
            const sseStream = createSSEProxyStream(
              streamed.response.body,
              streamed.tier,
              streamed.upstreamHeaders,
              streamed.attempts,
              request.model,
              {
                forwardNamedEvents:
                  req.headers.get('x-zedge-sse-events')?.toLowerCase() ===
                  'passthrough',
                suppressPrefillProgress: isTitleGenerationRequest(body),
              },
            );
            return new Response(sseStream, {
              headers: {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                Connection: 'keep-alive',
                'Access-Control-Allow-Origin': '*',
                'X-Zedge-Tier': streamed.tier,
                'X-Zedge-Agentic': 'true',
                ...streamed.upstreamHeaders,
                ...buildAttemptHeaders(streamed.attempts),
              },
            });
          }
        }
        const encoder = new TextEncoder();
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(zedOpenAiRoleChunk(request.model));
              const keepalive = setInterval(() => {
                try {
                  controller.enqueue(zedOpenAiKeepaliveChunk(request.model));
                } catch {
                  /* stream already closed */
                }
              }, 15_000);
              try {
                const { runCompanionAgenticChatCompletion } = await import(
                  './agentic-orchestrator.ts'
                );
                const result = await runCompanionAgenticChatCompletion(
                  request,
                  body
                );
                const inner = chatCompletionToSseStream(
                  result as unknown as Record<string, unknown>
                );
                const reader = inner.getReader();
                for (;;) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  if (value) controller.enqueue(value);
                }
              } catch (err) {
                const message =
                  err instanceof Error ? err.message : String(err);
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({
                      error: { message, type: 'server_error', agentic: true },
                    })}\n\n`
                  )
                );
                controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              } finally {
                clearInterval(keepalive);
                controller.close();
              }
            },
          }),
          {
            headers: {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              Connection: 'keep-alive',
              'Access-Control-Allow-Origin': '*',
              'X-Zedge-Tier': 'companion-agentic',
              'X-Zedge-Agentic': 'true',
            },
          }
        );
      }

      try {
        const { runCompanionAgenticChatCompletion } = await import(
          './agentic-orchestrator.ts'
        );
        const result = await runCompanionAgenticChatCompletion(request, body);
        return new Response(JSON.stringify(result), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
            'X-Zedge-Tier': 'companion-agentic',
            'X-Zedge-Agentic': 'true',
          },
        });
      } catch (err) {
        return jsonResponse(
          {
            error: err instanceof Error ? err.message : String(err),
            agentic: true,
          },
          500
        );
      }
    }

    // Fast default: bare inference routes through Moonshine via infer().
    // Agentic mode is only entered when the request explicitly asks for tools.

    if (request.stream) {
      const encoder = new TextEncoder();
      const buildUpstream = async (): Promise<Response> => {
      const result = await infer(request);
      const attemptHeaders = buildAttemptHeaders(result.attempts);
      if (!result.response.ok) {
        return new Response(result.response.body, {
          status: result.response.status,
          headers: {
            'Content-Type':
              result.response.headers.get('content-type') ??
              'application/json',
            'Access-Control-Allow-Origin': '*',
            'X-Zedge-Tier': result.tier,
            ...result.upstreamHeaders,
            ...attemptHeaders,
          },
        });
      }
      const contentType = result.response.headers.get('content-type') ?? '';

      if (contentType.includes('text/event-stream') && result.response.body) {
        const sseStream = createSSEProxyStream(
          result.response.body,
          result.tier,
          result.upstreamHeaders,
          result.attempts,
          request.model,
          {
            forwardNamedEvents:
              req.headers.get('x-zedge-sse-events')?.toLowerCase() ===
              'passthrough',
            suppressPrefillProgress: isTitleGenerationRequest(body),
          }
        );

        return new Response(sseStream, {
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'Access-Control-Allow-Origin': '*',
            'X-Zedge-Tier': result.tier,
            ...result.upstreamHeaders,
            ...attemptHeaders,
          },
        });
      }

      // Fallback: when the winning tier returned JSON instead of SSE, convert
      // the completed response into OpenAI-style SSE chunks for Zed.
      const data = await extractResponseData(result.response, request.model);
      const content =
        (
          data as Record<string, unknown> & {
            choices?: Array<{ message?: { content?: string } }>;
          }
        )?.choices?.[0]?.message?.content ?? '';
      const id = data.id ?? `chatcmpl-${Date.now()}`;
      const created = data.created ?? Math.floor(Date.now() / 1000);
      const model = data.model ?? request.model;
      const fallbackNotice = buildFallbackNotice(
        result.tier,
        request.model,
        String(model),
        result.attempts
      );
      const sseContent = fallbackNotice
        ? `${fallbackNotice}\n\n${content}`
        : content;

      const encoder = new TextEncoder();
      // Split on word boundaries with leading whitespace so clients that trim
      // trailing chunk text still render normal word gaps.
      const tokens = sseContent.match(/\s*\S+/g) ?? [sseContent];

      const sseStream = new ReadableStream<Uint8Array>({
        async start(controller) {
          // Emit each token as a separate SSE delta chunk
          for (let i = 0; i < tokens.length; i++) {
            const chunk = {
              id,
              object: 'chat.completion.chunk',
              created,
              model,
              choices: [
                {
                  index: 0,
                  delta:
                    i === 0
                      ? { role: 'assistant', content: tokens[i] }
                      : { content: tokens[i] },
                  finish_reason: null,
                },
              ],
            };
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`)
            );
            // Small delay between tokens for streaming feel (~30 tokens/sec)
            if (i < tokens.length - 1) {
              await new Promise((r) => setTimeout(r, 30));
            }
          }

          // Finish chunk with usage stats
          const finishChunk = {
            id,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [
              {
                index: 0,
                delta: {},
                finish_reason: 'stop',
              },
            ],
            usage: data.usage ?? {
              prompt_tokens: 0,
              completion_tokens: tokens.length,
              total_tokens: tokens.length,
            },
          };
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(finishChunk)}\n\n`)
          );

          // Done sentinel
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });

      return new Response(sseStream, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*',
          'X-Zedge-Tier': result.tier,
          ...(fallbackNotice
            ? { 'X-Zedge-Fallback-Notice': fallbackNotice }
            : {}),
          ...result.upstreamHeaders,
          ...attemptHeaders,
        },
      });
      };

      return new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(zedOpenAiRoleChunk(request.model));
            const keepalive = setInterval(() => {
              try {
                controller.enqueue(zedOpenAiKeepaliveChunk(request.model));
              } catch {
                /* stream already closed */
              }
            }, 15_000);
            try {
              const upstream = await buildUpstream();
              if (!upstream.ok || !upstream.body) {
                const text = await upstream
                  .text()
                  .catch(() => upstream.statusText);
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({
                      error: {
                        message: text.slice(0, 400),
                        type: 'overloaded',
                        status: upstream.status,
                      },
                    })}\n\n`
                  )
                );
                controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                return;
              }
              const reader = upstream.body.getReader();
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value) controller.enqueue(value);
              }
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    error: { message, type: 'server_error' },
                  })}\n\n`
                )
              );
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            } finally {
              clearInterval(keepalive);
              controller.close();
            }
          },
        }),
        {
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'Access-Control-Allow-Origin': '*',
          },
        }
      );
    }

    const inferRequest = { ...request, stream: false };
    const result = await infer(inferRequest);
    const attemptHeaders = buildAttemptHeaders(result.attempts);
    if (!result.response.ok) {
      return new Response(result.response.body, {
        status: result.response.status,
        headers: {
          'Content-Type':
            result.response.headers.get('content-type') ?? 'application/json',
          'Access-Control-Allow-Origin': '*',
          'X-Zedge-Tier': result.tier,
          ...attemptHeaders,
          ...result.upstreamHeaders,
        },
      });
    }
    const data = await extractResponseData(result.response);
    const resolvedModel =
      typeof data.model === 'string' ? data.model : request.model;
    const fallbackNotice = buildFallbackNotice(
      result.tier,
      request.model,
      resolvedModel,
      result.attempts
    );

    // Warn loudly when inference fails and falls back to echo
    if (result.tier === 'echo') {
      console.error(
        '\nZEDGE INFERENCE FAILURE',
        `\n  Model: ${request.model}`,
        `\n  All inference tiers failed. Using echo fallback only.`,
        `\n  Attempts: ${result.attempts
          .map((a) => `${a.tier}(${a.status})`)
          .join(', ')}`,
        `\n  User will see only their message echoed back.`,
        '\n'
      );
    } else if (result.tier === 'wasm') {
      console.warn(
        '\nZEDGE FALLBACK TO LOCAL WASM',
        `\n  Model: ${request.model} → ${resolvedModel}`,
        `\n  Inference tiers failed, using local WASM (lower quality)`,
        '\n'
      );
    }

    const decoratedData = prependFallbackNoticeToContent(data, fallbackNotice);

    // Auto-learn from this conversation (non-blocking)
    const responseContent =
      (
        data as Record<string, unknown> & {
          choices?: Array<{ message?: { content?: string } }>;
        }
      )?.choices?.[0]?.message?.content ?? '';
    if (responseContent) {
      import('./inference-bridge.ts')
        .then(({ autoLearnFromInference }) => {
          autoLearnFromInference(request, responseContent, result.tier);
        })
        .catch(() => {});
    }

    return new Response(JSON.stringify(decoratedData), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'X-Zedge-Tier': result.tier,
        ...(fallbackNotice
          ? { 'X-Zedge-Fallback-Notice': fallbackNotice }
          : {}),
        ...result.upstreamHeaders,
        ...attemptHeaders,
      },
    });
  }

  // Code completions (FIM — fill-in-middle)
  if (path === '/v1/completions' && req.method === 'POST') {
    const body = (await req.json()) as CompletionRequestBody;
    const prompt = body.prompt ?? '';
    const model = body.model ?? 'qwen-2.5-coder-7b';
    const maxTokens = body.max_tokens ?? 128;
    const temperature = body.temperature ?? 0.2;

    // Detect FIM markers — route to optimized fast path
    const hasFimMarkers =
      prompt.includes('<|fim_prefix|>') ||
      prompt.includes('<fim_prefix>') ||
      prompt.includes('<PRE>') ||
      prompt.includes('<｜fim▁begin｜>');

    if (hasFimMarkers) {
      // --- FIM Fast Path: cache check → race Cloud Run + WASM ---

      // Extract prefix/suffix from FIM-formatted prompt
      let prefix = prompt;
      let suffix = '';
      for (const [, tokens] of Object.entries({
        qwen: { p: '<|fim_prefix|>', s: '<|fim_suffix|>', m: '<|fim_middle|>' },
        star: { p: '<fim_prefix>', s: '<fim_suffix>', m: '<fim_middle>' },
        code: { p: '<PRE>', s: '<SUF>', m: '<MID>' },
        deep: { p: '<｜fim▁begin｜>', s: '<｜fim▁hole｜>', m: '<｜fim▁end｜>' },
      })) {
        if (prompt.includes(tokens.p)) {
          const afterPrefix = prompt.split(tokens.p)[1] ?? '';
          const parts = afterPrefix.split(tokens.s);
          prefix = parts[0] ?? '';
          suffix = (parts[1] ?? '').split(tokens.m)[0] ?? '';
          break;
        }
      }

      // Cache check (sub-1ms on hit)
      const filePath = url.searchParams.get('file') ?? 'unknown';
      const cursorLine = parseInt(url.searchParams.get('line') ?? '0', 10);
      const cacheKey = fimCacheKey(filePath, cursorLine, prefix);
      const cached = fimCache.get(cacheKey);

      if (cached) {
        return new Response(
          JSON.stringify({
            id: `cmpl-cache-${Date.now()}`,
            object: 'text_completion',
            created: Math.floor(Date.now() / 1000),
            model: cached.model,
            choices: [
              { text: cached.completion, index: 0, finish_reason: 'stop' },
            ],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          }),
          {
            headers: {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
              'X-Zedge-Tier': cached.tier,
              'X-Zedge-Cache': 'hit',
            },
          }
        );
      }

      // Cache miss — race Cloud Run + WASM
      const fimResult = await inferFim(
        prefix,
        suffix,
        model,
        maxTokens,
        temperature
      );

      // Populate cache
      fimCache.set(cacheKey, {
        completion: fimResult.completion,
        model: fimResult.model,
        tier: fimResult.tier,
        createdAt: Date.now(),
      });

      // Speculative pre-fetch for next line
      speculativePrefetch(
        filePath,
        cursorLine + 1,
        prefix + fimResult.completion,
        suffix,
        model,
        async (p, s, m) => {
          const r = await inferFim(p, s, m, maxTokens, temperature);
          return r.completion
            ? { completion: r.completion, tier: r.tier }
            : null;
        }
      );

      const attemptHeaders = buildAttemptHeaders(fimResult.attempts);
      return new Response(
        JSON.stringify({
          id: `cmpl-fim-${Date.now()}`,
          object: 'text_completion',
          created: Math.floor(Date.now() / 1000),
          model: fimResult.model,
          choices: [
            { text: fimResult.completion, index: 0, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        }),
        {
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
            'X-Zedge-Tier': fimResult.tier,
            'X-Zedge-Cache': 'miss',
            'X-Zedge-FIM-Ms': String(fimResult.durationMs),
            ...attemptHeaders,
          },
        }
      );
    }

    // --- Standard completion (non-FIM): route through chat inference ---
    const messages: ChatCompletionRequest['messages'] = [
      {
        role: 'system',
        content:
          'You are a code completion assistant. Complete the code that follows. Output ONLY the completion, no explanation, no markdown fences.',
      },
      { role: 'user', content: prompt },
    ];

    const request: ChatCompletionRequest = {
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
    };

    const result = await infer(request);
    const completionAttemptHeaders = buildAttemptHeaders(result.attempts);
    const data = await extractResponseData(result.response);
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'X-Zedge-Tier': result.tier,
        ...result.upstreamHeaders,
        ...completionAttemptHeaders,
      },
    });
  }

  if (path === '/zedge/model-selection' && req.method === 'GET') {
    return jsonResponse(await getModelSelectionPayload());
  }

  if (path === '/zedge/model-selection' && req.method === 'POST') {
    const body = (await req.json()) as ModelSelectionRequestBody;
    const model = body.model?.trim();
    if (!model) {
      return jsonResponse({ ok: false, error: 'model is required' }, 400);
    }
    const timeoutMs = Math.max(
      1_000,
      Math.min(Math.trunc(body.timeout_ms ?? 30_000), 120_000)
    );
    const result = await selectZedgeModel(
      model,
      body.reconcile !== false,
      timeoutMs
    );
    return jsonResponse(result.payload, result.status);
  }

  // Models list
  if (path === '/v1/models' && req.method === 'GET') {
    const models = await getModels();
    return jsonResponse({ object: 'list', data: models });
  }

  // Embeddings
  if (path === '/v1/embeddings' && req.method === 'POST') {
    const body = (await req.json()) as EmbeddingRequestBody;
    const resp = await embed(body.input ?? '', body.model);
    const data = await resp.json();
    return jsonResponse(data);
  }

  // ==================== Compute Pool ====================

  if (path === '/compute-pool/join' && req.method === 'POST') {
    const status = await joinPool();
    return jsonResponse(status);
  }

  if (path === '/compute-pool/leave' && req.method === 'POST') {
    const status = await leavePool();
    return jsonResponse(status);
  }

  if (path === '/compute-pool/status' && req.method === 'GET') {
    return jsonResponse(getPoolStatus());
  }

  // ==================== P2P Mesh ====================

  if (path === '/mesh/start' && req.method === 'POST') {
    const status = startMesh();
    return jsonResponse(status);
  }

  if (path === '/mesh/stop' && req.method === 'POST') {
    const status = stopMesh();
    return jsonResponse(status);
  }

  if (path === '/mesh/status' && req.method === 'GET') {
    return jsonResponse(getMeshStatus());
  }

  if (path === '/skymesh/status' && req.method === 'GET') {
    const { isSkymeshTeleportEnabled, SKYMESH_DEFAULT_CACHE_URL } =
      await import('./skymesh-cache.ts');
    return jsonResponse({
      enabled: isSkymeshTeleportEnabled(),
      cacheUrl:
        process.env.ZEDGE_SKYMESH_CACHE_URL ??
        getZedgeConfig().skyMeshCacheUrl ??
        SKYMESH_DEFAULT_CACHE_URL,
      qspecId: 'skymesh-query/v1',
      fatStationUrl:
        process.env.ZEDGE_FAT_STATION_URL ??
        process.env.FAT_STATION_URL ??
        'http://127.0.0.1:8000',
      envOverride: process.env.ZEDGE_SKYMESH_TELEPORT ?? null,
    });
  }

  if (path === '/skymesh/bridge/start' && req.method === 'POST') {
    const { startSkymeshBridge } = await import('./skymesh-bridge.ts');
    const cfg = getZedgeConfig();
    startSkymeshBridge({
      meshId:
        process.env.ZEDGE_SKYMESH_MESH_ID ?? cfg.skyMeshId ?? 'skymesh-global',
      bridgeToken:
        process.env.ZEDGE_SKYMESH_BRIDGE_TOKEN ?? cfg.skyMeshBridgeToken,
      models: cfg.computePool.allowedModels,
      port: cfg.port,
    });
    const { getSkymeshBridgeStatus } = await import('./skymesh-bridge.ts');
    return jsonResponse(getSkymeshBridgeStatus());
  }

  if (path === '/skymesh/bridge/stop' && req.method === 'POST') {
    const { stopSkymeshBridge, getSkymeshBridgeStatus } = await import(
      './skymesh-bridge.ts'
    );
    stopSkymeshBridge();
    return jsonResponse(getSkymeshBridgeStatus());
  }

  if (path === '/skymesh/bridge/status' && req.method === 'GET') {
    const { getSkymeshBridgeStatus } = await import('./skymesh-bridge.ts');
    return jsonResponse(getSkymeshBridgeStatus());
  }

  if (path === '/skymesh/warm' && req.method === 'POST') {
    const body = (await req.json()) as Record<string, unknown>;
    const prompt = body.prompt as string | undefined;
    const model = (body.model ?? 'default') as string;
    if (prompt) {
      const { prewarmSkymeshTeleport } = await import('./skymesh-cache.ts');
      const result = await prewarmSkymeshTeleport(
        prompt,
        model,
        process.env.ZEDGE_FAT_STATION_URL ?? 'http://127.0.0.1:8000',
        process.env.ZEDGE_SKYMESH_CACHE_URL ??
          'https://www-edgework-app.edgework.ai'
      );
      return jsonResponse(result ?? { hit: false });
    }
    return jsonResponse({ error: 'missing prompt' }, 400);
  }

  if (path === '/teams/create' && req.method === 'POST') {
    const body = (await req.json()) as Record<string, unknown>;
    const name = body.name as string | undefined;
    if (!name) {
      return jsonResponse({ error: 'missing team name' }, 400);
    }
    const { getTeamsManager } = await import('./teams.ts');
    const tm = getTeamsManager();
    try {
      const { team, inviteDeepLink } = tm.createTeam(name);
      return jsonResponse({ team, inviteDeepLink });
    } catch (err) {
      return jsonResponse({ error: String(err) }, 400);
    }
  }

  if (path === '/teams/join' && req.method === 'POST') {
    const body = (await req.json()) as Record<string, unknown>;
    const teamId = body.teamId as string | undefined;
    const token = body.token as string | undefined;
    if (!teamId) {
      return jsonResponse({ error: 'missing teamId' }, 400);
    }
    const { getTeamsManager } = await import('./teams.ts');
    const tm = getTeamsManager();
    try {
      const team = tm.joinTeam(teamId, token);
      return jsonResponse({ team });
    } catch (err) {
      return jsonResponse({ error: String(err) }, 400);
    }
  }

  if (path === '/teams/leave' && req.method === 'POST') {
    const { getTeamsManager } = await import('./teams.ts');
    const tm = getTeamsManager();
    tm.leaveTeam();
    return jsonResponse({ ok: true });
  }

  if (path === '/teams/invite' && req.method === 'GET') {
    const { getTeamsManager } = await import('./teams.ts');
    const tm = getTeamsManager();
    try {
      const result = tm.inviteToTeam();
      return jsonResponse(result);
    } catch (err) {
      return jsonResponse({ error: String(err) }, 400);
    }
  }

  if (path === '/teams/status' && req.method === 'GET') {
    const { getTeamsManager } = await import('./teams.ts');
    const tm = getTeamsManager();
    return jsonResponse(tm.getTeamStatus());
  }

  // Peer-to-peer inference endpoint (called by other mesh nodes)
  if (path === '/mesh/infer' && req.method === 'POST') {
    // Only accept mesh inference when the mesh is running
    const meshRunning = getMeshStatus();
    if (!meshRunning.running) {
      return jsonResponse({ error: 'Mesh is not running' }, 503);
    }
    const body = (await req.json()) as ChatRequestBody;
    const request: ChatCompletionRequest = {
      model: body.model ?? getZedgeConfig().preferredModel,
      messages: (body.messages ?? []) as ChatCompletionRequest['messages'],
      temperature: body.temperature,
      max_tokens: body.max_tokens,
    };
    const response = await handlePeerRequest(request);
    const data = await response.json();
    return jsonResponse(data);
  }

  // ==================== Superinference ====================

  if (path === '/v1/superinference' && req.method === 'POST') {
    const body = (await req.json()) as SuperinferenceRequestBody;
    const result = await superinfer({
      request: {
        model: body.model ?? getZedgeConfig().preferredModel,
        messages: (body.messages ?? []) as ChatCompletionRequest['messages'],
        temperature: body.temperature,
        max_tokens: body.max_tokens,
      },
      models: body.models,
      strategy: body.strategy ?? 'fastest',
      timeoutMs: body.timeout_ms,
    });
    return jsonResponse(result);
  }

  if (path === '/v1/superinference/recursive' && req.method === 'POST') {
    const body = (await req.json()) as RecursiveRequestBody;
    const result = await recursiveSuperinfer({
      prompt: body.prompt ?? '',
      models: body.models,
      strategy: body.strategy ?? 'consensus',
      maxDepth: body.max_depth,
      maxTokenBudget: body.max_token_budget,
    });
    return jsonResponse(result);
  }

  // ==================== ACP Agent ====================

  // Create agent session
  if (path === '/agent/session' && req.method === 'POST') {
    const body = (await req.json()) as AgentSessionRequestBody;
    if (!body.workspace_path) {
      return jsonResponse({ error: 'workspace_path is required' }, 400);
    }
    const capabilities: AgentCapabilities = {
      processExec: body.capabilities?.processExec ?? [],
      fileRead: body.capabilities?.fileRead ?? true,
      fileWrite: body.capabilities?.fileWrite ?? false,
      gitAccess: body.capabilities?.gitAccess ?? true,
    };
    const session = createSession(body.workspace_path, capabilities);
    return jsonResponse({
      session_id: session.id,
      workspace_path: session.workspacePath,
      capabilities: session.capabilities,
    });
  }

  // Agent turn (chat with tools)
  if (path === '/agent/turn' && req.method === 'POST') {
    const body = (await req.json()) as AgentTurnRequestBody;
    if (!body.session_id || !body.message) {
      return jsonResponse(
        { error: 'session_id and message are required' },
        400
      );
    }
    const session = getSession(body.session_id);
    if (!session) {
      return jsonResponse({ error: 'Session not found' }, 404);
    }
    const response = await agentTurn(body.session_id, body.message);
    return jsonResponse(response);
  }

  // Delete agent session
  if (path.startsWith('/agent/session/') && req.method === 'DELETE') {
    const sessionId = path.slice('/agent/session/'.length);
    deleteSession(sessionId);
    return jsonResponse({ deleted: true });
  }

  // Moonshine-owned Rust coding agent. Zedge is only the editor/client adaptor.
  if (path === '/moonshine/agent/exec' && req.method === 'POST') {
    const body = (await req.json()) as MoonshineAgentExecRequestBody;
    const result = await runMoonshineAgentExec(body);
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  if (path === '/moonshine/agent/verify' && req.method === 'POST') {
    const body = (await req.json()) as MoonshineAgentVerifyRequestBody;
    const result = await runMoonshineAgentVerify(body);
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  if (path === '/moonshine/agent/providers' && req.method === 'GET') {
    const workspacePath = resolvePath(
      url.searchParams.get('workspace_path') || getWorkspaceRootPath()
    );
    const timeoutMs = numberSearchParam(
      url,
      'timeout_ms',
      30_000,
      1_000,
      120_000
    );
    const result = await runMoonshineAgentProviders(workspacePath, timeoutMs);
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  if (path === '/moonshine/agent/runs' && req.method === 'GET') {
    const workspacePath = resolvePath(
      url.searchParams.get('workspace_path') || getWorkspaceRootPath()
    );
    const limit = numberSearchParam(url, 'limit', 20, 1, 200);
    const timeoutMs = numberSearchParam(
      url,
      'timeout_ms',
      30_000,
      1_000,
      120_000
    );
    const result = await runMoonshineAgentRuns(workspacePath, limit, timeoutMs);
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  if (path.startsWith('/moonshine/agent/runs/') && req.method === 'GET') {
    const runId = decodeURIComponent(
      path.slice('/moonshine/agent/runs/'.length)
    );
    const workspacePath = resolvePath(
      url.searchParams.get('workspace_path') || getWorkspaceRootPath()
    );
    const timeoutMs = numberSearchParam(
      url,
      'timeout_ms',
      30_000,
      1_000,
      120_000
    );
    const result = await runMoonshineAgentReplay(
      workspacePath,
      runId,
      timeoutMs
    );
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  if (path === '/moonshine/agent/tools' && req.method === 'GET') {
    const workspacePath = resolvePath(
      url.searchParams.get('workspace_path') || getWorkspaceRootPath()
    );
    const runId = url.searchParams.get('run_id');
    const limit = numberSearchParam(url, 'limit', 50, 1, 500);
    const timeoutMs = numberSearchParam(
      url,
      'timeout_ms',
      30_000,
      1_000,
      120_000
    );
    const result = await runMoonshineAgentTools(
      workspacePath,
      runId,
      limit,
      timeoutMs
    );
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  if (
    path.startsWith('/moonshine/agent/tools/') &&
    (path.endsWith('/approve') || path.endsWith('/deny')) &&
    req.method === 'POST'
  ) {
    const parts = path.split('/').filter(Boolean);
    const runId = parts[3];
    const intentId = parts[4];
    const decision = parts[5] === 'approve' ? 'approve' : 'deny';
    if (!runId || !intentId) {
      return jsonResponse({ error: 'run_id and intent_id are required' }, 400);
    }
    const body =
      (await req.json()) as MoonshineAgentPermissionDecisionRequestBody;
    const workspacePath = resolvePath(
      body.workspace_path || getWorkspaceRootPath()
    );
    const result = await runMoonshineAgentToolDecision(
      workspacePath,
      decodeURIComponent(runId),
      decodeURIComponent(intentId),
      decision,
      body.timeout_ms
    );
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  if (path === '/moonshine/agent/permissions' && req.method === 'GET') {
    const workspacePath = resolvePath(
      url.searchParams.get('workspace_path') || getWorkspaceRootPath()
    );
    return jsonResponse({
      workspace_path: workspacePath,
      pending: listMoonshineAgentPermissions(workspacePath),
    });
  }

  if (
    path.startsWith('/moonshine/agent/permissions/') &&
    (path.endsWith('/approve') || path.endsWith('/deny')) &&
    req.method === 'POST'
  ) {
    const parts = path.split('/').filter(Boolean);
    const runId = parts[3];
    const decision = parts[4] === 'approve' ? 'approve' : 'deny';
    if (!runId) {
      return jsonResponse({ error: 'run_id is required' }, 400);
    }
    const body =
      (await req.json()) as MoonshineAgentPermissionDecisionRequestBody;
    const workspacePath = resolvePath(
      body.workspace_path || getWorkspaceRootPath()
    );
    const result = await runMoonshineAgentResume(
      workspacePath,
      runId,
      decision,
      body.timeout_ms
    );
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  // ==================== Multi-File Agent ====================

  if (path === '/agent/multi-file' && req.method === 'POST') {
    const body = (await req.json()) as {
      instruction?: string;
      target_files?: string[];
      model?: string;
    };
    if (!body.instruction) {
      return jsonResponse({ error: 'instruction is required' }, 400);
    }
    const { executeMultiFileEdit } = await import('./multi-file-agent.ts');
    const result = await executeMultiFileEdit({
      instruction: body.instruction,
      workspacePath: process.env.AEON_ROOT || process.cwd(),
      targetFiles: body.target_files,
      model: body.model,
    });
    return jsonResponse(
      result,
      result.failedCount > 0 && result.appliedCount === 0 ? 400 : 200
    );
  }

  // ==================== Agent Swarm ====================

  if (path === '/agent/swarm/start' && req.method === 'POST') {
    const body = (await req.json()) as {
      task?: string;
      roles?: string[];
      target_files?: string[];
    };
    if (!body.task || !body.roles?.length) {
      return jsonResponse({ error: 'task and roles[] are required' }, 400);
    }
    const { AgentSwarm } = await import('./agent-swarm.ts');
    const { CrdtBridge } = await import('./crdt-bridge.ts');
    // Create a lightweight swarm (no full CRDT init needed for status tracking)
    const swarm = new AgentSwarm({} as InstanceType<typeof CrdtBridge>);
    try {
      const status = await swarm.start({
        task: body.task,
        roles: body.roles,
        targetFiles: body.target_files,
      });
      return jsonResponse(status);
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : String(err) },
        400
      );
    }
  }

  if (path === '/agent/swarm/roles' && req.method === 'GET') {
    const { AgentSwarm } = await import('./agent-swarm.ts');
    const { AGENT_ROLES } = await import('./agent-roles.ts');
    return jsonResponse({
      roles: AgentSwarm.listRoles(),
      details: Object.values(AGENT_ROLES).map((r) => ({
        id: r.id,
        displayName: r.displayName,
        mode: r.mode,
        strategy: r.strategy,
        color: r.color,
        filePattern: r.filePattern,
      })),
    });
  }

  // ==================== Theme Engine ====================

  if (path === '/theme/current' && req.method === 'GET') {
    const { getThemePalette } = await import('./theme-engine.ts');
    const filePath = url.searchParams.get('file') ?? undefined;
    return jsonResponse(getThemePalette(filePath));
  }

  // ==================== Cloud CERA Agent Sessions ====================

  if (path === '/cloud-agent/start' && req.method === 'POST') {
    const body = (await req.json()) as {
      agent_name?: string;
      task?: string;
      target_files?: string[];
      model?: string;
    };
    if (!body.agent_name || !body.task) {
      return jsonResponse({ error: 'agent_name and task are required' }, 400);
    }
    const { startCloudAgent } = await import('./cloud-agent-session.ts');
    const session = await startCloudAgent({
      agentName: body.agent_name,
      task: body.task,
      targetFiles: body.target_files,
      model: body.model,
    });
    return jsonResponse(session);
  }

  if (path === '/cloud-agent/sessions' && req.method === 'GET') {
    const { listSessions } = await import('./cloud-agent-session.ts');
    return jsonResponse({ sessions: listSessions() });
  }

  if (path.startsWith('/cloud-agent/session/') && req.method === 'GET') {
    const sessionId = path.split('/').pop();
    if (!sessionId) return jsonResponse({ error: 'session ID required' }, 400);
    const { getSession } = await import('./cloud-agent-session.ts');
    const session = getSession(sessionId);
    if (!session) return jsonResponse({ error: 'Session not found' }, 404);
    return jsonResponse(session);
  }

  if (path.startsWith('/cloud-agent/stream/') && req.method === 'GET') {
    const sessionId = path.split('/').pop();
    if (!sessionId) return jsonResponse({ error: 'session ID required' }, 400);
    const { createSessionStream } = await import('./cloud-agent-session.ts');
    return new Response(createSessionStream(sessionId), {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  if (path.startsWith('/cloud-agent/cancel/') && req.method === 'POST') {
    const sessionId = path.split('/').pop();
    if (!sessionId) return jsonResponse({ error: 'session ID required' }, 400);
    const { cancelSession } = await import('./cloud-agent-session.ts');
    return jsonResponse({ cancelled: cancelSession(sessionId) });
  }

  // ==================== Topology Runner ====================

  if (path === '/gnosis/run' && req.method === 'POST') {
    const body = (await req.json()) as {
      file_path?: string;
      input?: unknown;
      strategy?: 'cannon' | 'linear';
    };
    if (!body.file_path)
      return jsonResponse({ error: 'file_path is required' }, 400);
    const { runTopology } = await import('./topology-runner.ts');
    const result = await runTopology({
      filePath: body.file_path,
      input: body.input,
      strategy: body.strategy,
    });
    return jsonResponse(result, result.success ? 200 : 400);
  }

  if (path === '/gnosis/run/stream' && req.method === 'GET') {
    const { createRunStream } = await import('./topology-runner.ts');
    return new Response(createRunStream(), {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  // ==================== Observatory ====================

  if (path === '/observatory' && req.method === 'GET') {
    const { getObservatorySnapshot } = await import('./observatory.ts');
    return jsonResponse(await getObservatorySnapshot());
  }

  if (path === '/observatory/stream' && req.method === 'GET') {
    const { createObservatoryStream } = await import('./observatory.ts');
    return new Response(createObservatoryStream(), {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  if (path === '/observatory/trends' && req.method === 'GET') {
    const { computeTrends } = await import('./observatory-history.ts');
    return jsonResponse({ trends: computeTrends() });
  }

  if (path === '/observatory/void-boundary' && req.method === 'GET') {
    const { computeSystemVoidBoundary } = await import(
      './observatory-history.ts'
    );
    return jsonResponse(computeSystemVoidBoundary());
  }

  if (path === '/observatory/history' && req.method === 'GET') {
    const limitParam = url.searchParams.get('limit');
    const { getHistory, getHistorySize } = await import(
      './observatory-history.ts'
    );
    const limit = limitParam ? parseInt(limitParam, 10) : 50;
    return jsonResponse({
      entries: getHistory(limit),
      total: getHistorySize(),
    });
  }

  // ==================== Federated Void Sync ====================

  if (path === '/void-sync/status' && req.method === 'GET') {
    const { federatedVoidSync } = await import('./federated-void-sync.ts');
    return jsonResponse(federatedVoidSync.getStatus());
  }

  if (path === '/void-sync/handshake' && req.method === 'POST') {
    const { federatedVoidSync } = await import('./federated-void-sync.ts');
    const body = (await req.json()) as {
      target_device_id?: string;
      ucan_token?: string;
    };
    if (!body.target_device_id || !body.ucan_token) {
      return jsonResponse(
        { error: 'target_device_id and ucan_token required' },
        400
      );
    }
    const handshake = federatedVoidSync.initiateHandshake(
      body.target_device_id,
      body.ucan_token
    );
    return jsonResponse(handshake);
  }

  if (path === '/void-sync/accept' && req.method === 'POST') {
    const { federatedVoidSync } = await import('./federated-void-sync.ts');
    const body = (await req.json()) as {
      from_device_id?: string;
      ucan_token?: string;
    };
    if (!body.from_device_id || !body.ucan_token) {
      return jsonResponse(
        { error: 'from_device_id and ucan_token required' },
        400
      );
    }
    const accepted = federatedVoidSync.acceptHandshake(
      body.from_device_id,
      body.ucan_token
    );
    return jsonResponse({ accepted });
  }

  if (path === '/void-sync/receive' && req.method === 'POST') {
    const { federatedVoidSync } = await import('./federated-void-sync.ts');
    const body = (await req.json()) as {
      device_id?: string;
      deficit?: number;
      rounds?: number;
      model_id?: string;
    };
    if (body.device_id === undefined || body.deficit === undefined) {
      return jsonResponse({ error: 'device_id and deficit required' }, 400);
    }
    const accepted = federatedVoidSync.receiveDeficit({
      type: 'void-deficit',
      deviceId: body.device_id,
      modelId: body.model_id ?? 'unknown',
      deficit: body.deficit,
      rounds: body.rounds ?? 0,
      timestamp: Date.now(),
    });
    return jsonResponse({ accepted });
  }

  if (path === '/void-sync/handshakes' && req.method === 'GET') {
    const { federatedVoidSync } = await import('./federated-void-sync.ts');
    return jsonResponse({ handshakes: federatedVoidSync.getHandshakes() });
  }

  // Void sync transport (DashRelay room + line-scoped deficits)
  if (path === '/void-sync/connect' && req.method === 'POST') {
    const body = (await req.json()) as { workspace_id?: string };
    if (!body.workspace_id)
      return jsonResponse({ error: 'workspace_id required' }, 400);
    const { connectVoidSyncRoom } = await import('./void-sync-transport.ts');
    const room = await connectVoidSyncRoom(body.workspace_id);
    return jsonResponse(room);
  }

  if (path === '/void-sync/disconnect' && req.method === 'POST') {
    const { disconnectVoidSyncRoom } = await import('./void-sync-transport.ts');
    disconnectVoidSyncRoom();
    return jsonResponse({ disconnected: true });
  }

  if (path === '/void-sync/room' && req.method === 'GET') {
    const { getRoomStatus } = await import('./void-sync-transport.ts');
    return jsonResponse(getRoomStatus());
  }

  if (path === '/void-sync/line-deficit' && req.method === 'GET') {
    const filePath = url.searchParams.get('file');
    const startLine = url.searchParams.get('start');
    const endLine = url.searchParams.get('end');
    if (!filePath)
      return jsonResponse({ error: 'file query param required' }, 400);
    const { computeLineScopedDeficit, getFileDeficitMap } = await import(
      './void-sync-transport.ts'
    );
    if (startLine && endLine) {
      const deficit = computeLineScopedDeficit(filePath, [
        parseInt(startLine, 10),
        parseInt(endLine, 10),
      ]);
      return jsonResponse(deficit);
    }
    const deficits = getFileDeficitMap(filePath);
    return jsonResponse({ deficits, count: deficits.length });
  }

  // ==================== Agent Breeding ====================

  if (path === '/breeding/status' && req.method === 'GET') {
    const { agentBreeding } = await import('./agent-breeding.ts');
    return jsonResponse(agentBreeding.getStatus());
  }

  if (path === '/breeding/run' && req.method === 'POST') {
    const { agentBreeding } = await import('./agent-breeding.ts');
    try {
      const cycle = await agentBreeding.runCycle();
      return jsonResponse(cycle);
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : String(err) },
        400
      );
    }
  }

  if (path === '/breeding/stream' && req.method === 'GET') {
    const { createBreedingStream } = await import('./agent-breeding.ts');
    return new Response(createBreedingStream(), {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  // ==================== Binary Protocol v2 ====================

  if (path === '/v1/binary/infer' && req.method === 'POST') {
    const contentType = req.headers.get('content-type') ?? '';
    if (!contentType.includes(BINARY_CONTENT_TYPE)) {
      return jsonResponse(
        {
          error: `Expected Content-Type: ${BINARY_CONTENT_TYPE}`,
        },
        415
      );
    }

    const buffer = await req.arrayBuffer();
    if (!isValidFrame(buffer)) {
      return jsonResponse({ error: 'Invalid binary frame' }, 400);
    }

    // Decode, process (pass through for now — mesh nodes use this for tensor transfer)
    const frame = binaryDecode(buffer);
    // Re-encode and return (echo for tensor routing validation)
    const encoded = binaryEncode(frame);
    return new Response(encoded, {
      headers: {
        'Content-Type': BINARY_CONTENT_TYPE,
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  // ==================== Auth ====================

  if (path === '/auth/login' && req.method === 'POST') {
    const result = await login();
    return jsonResponse(result, result.success || result.pending ? 200 : 401);
  }

  if (path === '/auth/logout' && req.method === 'POST') {
    logout();
    return jsonResponse({ success: true });
  }

  if (path === '/auth/whoami' && req.method === 'GET') {
    return jsonResponse(whoami());
  }

  // ==================== Latency Probing ====================

  if (path === '/probe/health' && req.method === 'GET') {
    return jsonResponse(getTierHealth());
  }

  if (path === '/probe/doctor/repair' && req.method === 'POST') {
    const { repairMoonshineStack } = await import('./moonshine-docker.ts');
    const repair = await repairMoonshineStack();
    const readiness = await getReadinessProbePayload();
    return jsonResponse({
      status: repair.ok ? 'ok' : repair.deferred ? 'deferred' : 'error',
      repair,
      checks: readiness.checks,
    });
  }

  if (path === '/probe/doctor' && req.method === 'GET') {
    const { getMoonshineStartupDiagnostics } = await import(
      './moonshine-docker.ts'
    );
    const moonshine = await getMoonshineStartupDiagnostics();
    const readiness = await getReadinessProbePayload();
    const disk = await (async () => {
      try {
        const { statfs } = await import('fs');
        return await new Promise<{
          path: string;
          freeMb: number;
          capacityPercent: number;
        }>((resolve, reject) => {
          statfs('/', (error, stats) => {
            if (error) {
              reject(error);
              return;
            }
            const freeMb = Math.floor(
              (Number(stats.bavail) * Number(stats.bsize)) / (1024 * 1024)
            );
            const total = Number(stats.blocks) * Number(stats.bsize);
            const free = Number(stats.bavail) * Number(stats.bsize);
            const capacityPercent =
              total > 0 ? Math.round(((total - free) / total) * 100) : 0;
            resolve({
              path: '/',
              freeMb,
              capacityPercent,
            });
          });
        });
      } catch {
        return null;
      }
    })();
    return jsonResponse({
      status:
        readiness.ready && moonshine.fatStationBinary ? 'ready' : 'degraded',
      companion: { port: getCompanionPort(), ready: readiness.ready },
      moonshine,
      disk,
      checks: readiness.checks,
      fixes: [
        'Free disk space if freeMb < 2048',
        'pnpm run zedge:doctor',
        'Start Docker Desktop OR pnpm run a0 -- run distributed-inference:build',
        'pnpm run zedge:restart',
        'Zed base URL: http://127.0.0.1:7331/v1',
      ],
    });
  }

  if (
    path === '/zed/settings/sync' &&
    (req.method === 'POST' || req.method === 'GET')
  ) {
    const { syncZedgeProviderAccess } = await import('./zed-provider-sync.ts');
    let syncResult = syncZedgeProviderAccess(getCompanionPort());
    try {
      const { getModels } = await import('./inference-bridge.ts');
      const modelList = await getModels({ refresh: false });
      syncResult = syncZedgeProviderAccess(
        getCompanionPort(),
        modelList.map((model) => model.id),
        process.env.ZEDGE_MOONSHINE_MODEL
      );
    } catch {
      // Keychain + api_url seeding alone clears Zed's missing-api-key banner.
    }
    return jsonResponse({
      ...syncResult,
      apiKey: 'zedge-local',
      note: 'Zed openai_compatible reads keys from macOS keychain or ZEDGE_API_KEY, not settings.json api_key',
    });
  }

  if (path === '/probe/ready' && req.method === 'GET') {
    const readiness = await getReadinessProbePayload();
    return jsonResponse(readiness, readiness.ready ? 200 : 503);
  }

  if (path === '/probe/results' && req.method === 'GET') {
    return jsonResponse(getProbeResults());
  }

  if (path === '/probe/fastest' && req.method === 'GET') {
    const model =
      url.searchParams.get('model') ?? getZedgeConfig().preferredModel;
    const tier = getFastestTier(model);
    return jsonResponse({ model, fastestTier: tier });
  }

  if (path === '/selftest/inference' && req.method === 'GET') {
    const model =
      url.searchParams.get('model') ?? getZedgeConfig().preferredModel;
    return jsonResponse(await runInferenceSelfTest(model));
  }

  // ==================== Neural Bridge ====================

  if (path === '/neural/status' && req.method === 'GET') {
    const { neuralBridge } = await import('./neural-bridge.ts');
    return jsonResponse(neuralBridge.getStatus());
  }

  if (path === '/neural/steering' && req.method === 'GET') {
    const { neuralBridge } = await import('./neural-bridge.ts');
    return jsonResponse({
      steering: neuralBridge.getLearnedSteering(),
      prompt: neuralBridge.getLearnedSteeringPrompt(),
    });
  }

  if (path === '/neural/categories' && req.method === 'GET') {
    const { neuralBridge } = await import('./neural-bridge.ts');
    return jsonResponse({ categories: neuralBridge.getLearnedSteering() });
  }

  // ==================== Resilient Streaming ====================

  if (path === '/v1/chat/completions/resilient' && req.method === 'POST') {
    const body = (await req.json()) as ChatRequestBody;
    const request: ChatCompletionRequest = {
      model: body.model ?? getZedgeConfig().preferredModel,
      messages: (body.messages ?? []) as ChatCompletionRequest['messages'],
      stream: true,
      temperature: body.temperature,
      max_tokens: body.max_tokens,
      top_p: body.top_p,
    };

    const stream = createResilientStream(request);
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
        'X-Zedge-Resilient': 'true',
      },
    });
  }

  if (path === '/stream/sessions' && req.method === 'GET') {
    return jsonResponse(getActiveSessions());
  }

  // ==================== Forge (ForgoCD) ====================

  if (path === '/forge/deploy' && req.method === 'POST') {
    if (!forgeBridge) {
      return jsonResponse({ error: 'Forge bridge not initialized' }, 503);
    }
    const body = (await req.json()) as ForgeDeployRequestBody;
    const result = await forgeBridge.deploy(body.project);
    return jsonResponse(result, result.success ? 200 : 400);
  }

  if (path === '/forge/status' && req.method === 'GET') {
    if (!forgeBridge) {
      return jsonResponse({ error: 'Forge bridge not initialized' }, 503);
    }
    return jsonResponse(forgeBridge.getStatus());
  }

  if (path === '/forge/projects' && req.method === 'GET') {
    if (!forgeBridge) {
      return jsonResponse({ error: 'Forge bridge not initialized' }, 503);
    }
    const projects = await forgeBridge.discoverProjects();
    return jsonResponse({
      count: projects.length,
      projects: projects.map((p) => ({
        name: p.name,
        dir: p.dir,
        kind: p.config.kind,
        runtime: p.config.runtime,
        port: p.config.port,
        buildCommand: p.config.buildCommand,
        configSource: p.configSource,
      })),
    });
  }

  if (path.startsWith('/forge/logs/') && req.method === 'GET') {
    if (!forgeBridge) {
      return jsonResponse({ error: 'Forge bridge not initialized' }, 503);
    }
    const processId = path.slice('/forge/logs/'.length);
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        for await (const line of forgeBridge!.getLogs(processId)) {
          controller.enqueue(encoder.encode(`data: ${line}\n\n`));
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  if (path.startsWith('/forge/stop/') && req.method === 'POST') {
    if (!forgeBridge) {
      return jsonResponse({ error: 'Forge bridge not initialized' }, 503);
    }
    const processId = path.slice('/forge/stop/'.length);
    await forgeBridge.stop(processId);
    return jsonResponse({ stopped: true, processId });
  }

  // ==================== CERA (Perturbation Engine) ====================

  if (path === '/cera/status' && req.method === 'GET') {
    if (!ceraBridge) {
      return jsonResponse({ error: 'CERA bridge not initialized' }, 503);
    }
    return jsonResponse(ceraBridge.getStatus());
  }

  if (path === '/cera/mutations' && req.method === 'GET') {
    if (!ceraBridge) {
      return jsonResponse({ error: 'CERA bridge not initialized' }, 503);
    }
    return jsonResponse(ceraBridge.getPending());
  }

  if (path === '/cera/history' && req.method === 'GET') {
    if (!ceraBridge) {
      return jsonResponse({ error: 'CERA bridge not initialized' }, 503);
    }
    return jsonResponse(ceraBridge.getHistory());
  }

  if (path.startsWith('/cera/accept/') && req.method === 'POST') {
    if (!ceraBridge) {
      return jsonResponse({ error: 'CERA bridge not initialized' }, 503);
    }
    const mutationId = path.slice('/cera/accept/'.length);
    const result = ceraBridge.accept(mutationId);
    if (!result) {
      return jsonResponse({ error: `Mutation ${mutationId} not found` }, 404);
    }
    return jsonResponse({ accepted: true, mutation: result });
  }

  if (path.startsWith('/cera/reject/') && req.method === 'POST') {
    if (!ceraBridge) {
      return jsonResponse({ error: 'CERA bridge not initialized' }, 503);
    }
    const mutationId = path.slice('/cera/reject/'.length);
    const result = ceraBridge.reject(mutationId);
    if (!result) {
      return jsonResponse({ error: `Mutation ${mutationId} not found` }, 404);
    }
    return jsonResponse({ rejected: true, mutation: result });
  }

  if (path === '/cera/events' && req.method === 'GET') {
    if (!ceraBridge) {
      return jsonResponse({ error: 'CERA bridge not initialized' }, 503);
    }
    const stream = ceraBridge.createSseStream();
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  // Daydream annotation stream -- live suggestions pushed to editor
  if (path === '/cera/daydream/annotations' && req.method === 'GET') {
    const { createAnnotationStream, getAnnotationClientCount } = await import(
      './daydream-annotations.ts'
    );
    return new Response(createAnnotationStream(), {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  if (
    path === '/cera/daydream/annotations/diagnostics' &&
    req.method === 'GET'
  ) {
    const { daydreamEngine } = await import('./daydream.ts');
    const { convertToDiagnostics } = await import('./daydream-annotations.ts');
    const fileParam = url.searchParams.get('file');
    if (!fileParam)
      return jsonResponse({ error: 'file query param required' }, 400);
    const candidates = daydreamEngine
      .getCandidates()
      .filter((c) => c.filePath === fileParam);
    const fileUri = fileParam.startsWith('file://')
      ? fileParam
      : `file://${fileParam}`;
    const diagnostics = convertToDiagnostics(candidates, fileUri);
    return jsonResponse({ diagnostics, count: diagnostics.length });
  }

  if (path === '/cera/daydream/structural/witness' && req.method === 'POST') {
    const body = (await req.json()) as { id?: string };
    if (!body.id) return jsonResponse({ error: 'id is required' }, 400);
    const { witnessStructuralCandidate } = await import('./structural-daydream.ts');
    const witness = witnessStructuralCandidate(body.id);
    if (witness === null) {
      return jsonResponse({ error: 'Candidate not found' }, 404);
    }
    return jsonResponse(witness);
  }

  if (path === '/cera/daydream/structural/preview' && req.method === 'POST') {
    const body = (await req.json()) as { id?: string };
    if (!body.id) return jsonResponse({ error: 'id is required' }, 400);
    const { previewStructuralCandidate } = await import('./structural-daydream.ts');
    const preview = previewStructuralCandidate(body.id);
    if (preview === null) {
      return jsonResponse({ error: 'No admissible preview' }, 409);
    }
    return jsonResponse(preview);
  }

  if (path === '/cera/daydream/structural/undo' && req.method === 'POST') {
    const body = (await req.json()) as { undo?: string };
    if (!body.undo) return jsonResponse({ error: 'undo token is required' }, 400);
    const { undoStructuralApply } = await import('./structural-daydream.ts');
    const result = undoStructuralApply(body.undo);
    return jsonResponse(result, result.undone ? 200 : 409);
  }

  if (path === '/cera/daydream/structural/metrics' && req.method === 'GET') {
    const { structuralMetricsSummary, structuralMetricsRecords } = await import(
      './structural-daydream.ts'
    );
    return jsonResponse({
      summary: structuralMetricsSummary(),
      records: structuralMetricsRecords(),
    });
  }

  if (path === '/cera/daydream/status' && req.method === 'GET') {
    const { daydreamEngine } = await import('./daydream.ts');
    return jsonResponse(daydreamEngine.getStatus());
  }

  if (path === '/cera/daydream/candidates' && req.method === 'GET') {
    const { daydreamEngine } = await import('./daydream.ts');
    return jsonResponse(daydreamEngine.getCandidates());
  }

  // Deterministic structural daydream: the same gutter shape, no inference.
  if (path === '/cera/daydream/structural' && req.method === 'GET') {
    const fileParam = url.searchParams.get('file');
    if (!fileParam) {
      return jsonResponse({ error: 'file query param required' }, 400);
    }
    try {
      const { structuralDaydreamForFile } = await import('./structural-daydream.ts');
      const rule = url.searchParams.get('rule');
      const line = Number(url.searchParams.get('line') ?? '0');
      const patternHash = url.searchParams.get('patternHash');
      const targetFinding =
        rule === null
          ? undefined
          : {
              file: fileParam,
              line: Number.isFinite(line) ? line : 0,
              rule,
              ...(patternHash === null ? {} : { patternHash }),
            };
      return jsonResponse(
        structuralDaydreamForFile(
          fileParam,
          targetFinding === undefined ? {} : { targetFinding }
        )
      );
    } catch (cause) {
      return jsonResponse(
        { error: cause instanceof Error ? cause.message : String(cause) },
        400
      );
    }
  }

  if (path === '/cera/daydream/dream' && req.method === 'POST') {
    const { daydreamEngine } = await import('./daydream.ts');
    const body = (await req.json()) as { file_path?: string };
    const cycle = await daydreamEngine.triggerDream(body.file_path);
    return jsonResponse({
      triggered: true,
      cycle,
    });
  }

  if (path === '/cera/daydream/accept' && req.method === 'POST') {
    const { daydreamEngine } = await import('./daydream.ts');
    const body = (await req.json()) as {
      id?: string;
      apply?: boolean;
      token?: string;
    };
    if (!body.id) return jsonResponse({ error: 'id is required' }, 400);
    const { applyStructuralCandidate, previewStructuralCandidate } = await import(
      './structural-daydream.ts'
    );
    let structural = null;
    if (body.apply !== false) {
      let token = body.token;
      if (token === undefined) {
        const preview = previewStructuralCandidate(body.id);
        token = preview?.token;
      }
      structural =
        token === undefined
          ? {
              applied: false,
              kind: 'function-extraction',
              files: [],
              reason: 'no admissible preview token',
            }
          : applyStructuralCandidate(body.id, token);
    }
    if (structural !== null) {
      return jsonResponse({ accepted: structural.applied, structural });
    }
    const candidate = daydreamEngine.acceptCandidate(body.id);
    if (!candidate) return jsonResponse({ error: 'Candidate not found' }, 404);

    // If apply=true, bridge the accepted candidate into multi-file-agent
    let editResult = null;
    if (body.apply !== false) {
      try {
        const { executeMultiFileEdit } = await import('./multi-file-agent.ts');
        editResult = await executeMultiFileEdit({
          instruction: candidate.suggestion,
          workspacePath: process.env.AEON_ROOT || process.cwd(),
          targetFiles: [candidate.filePath],
        });
      } catch {
        // Edit application is best-effort
      }
    }

    return jsonResponse({ accepted: true, candidate, editResult });
  }

  if (path === '/cera/daydream/reject' && req.method === 'POST') {
    const { daydreamEngine } = await import('./daydream.ts');
    const body = (await req.json()) as { id?: string };
    if (!body.id) return jsonResponse({ error: 'id is required' }, 400);
    const { rejectStructuralCandidate } = await import('./structural-daydream.ts');
    if (rejectStructuralCandidate(body.id)) {
      return jsonResponse({ rejected: true, structural: true });
    }
    const candidate = daydreamEngine.rejectCandidate(body.id);
    if (!candidate) return jsonResponse({ error: 'Candidate not found' }, 404);
    return jsonResponse({ rejected: true, candidate });
  }

  if (path === '/cera/daydream/activity' && req.method === 'POST') {
    const { daydreamEngine } = await import('./daydream.ts');
    const body = (await req.json()) as { file_path?: string };
    daydreamEngine.notifyActivity(body.file_path);
    return jsonResponse({ notified: true });
  }

  // Phase 3 wiring status
  if (path === '/phase3/status' && req.method === 'GET') {
    const { getPhase3Status } = await import('./wire-phase3.ts');
    return jsonResponse(getPhase3Status());
  }

  if (path === '/phase3/wire' && req.method === 'POST') {
    const { wirePhase3 } = await import('./wire-phase3.ts');
    const status = await wirePhase3();
    return jsonResponse(status);
  }

  // Void Map endpoints -- persistent rejection memory
  if (path === '/void-map/status' && req.method === 'GET') {
    const { voidMapStore } = await import('./void-map-store.ts');
    return jsonResponse(voidMapStore.getStatus());
  }

  if (path === '/void-map/query' && req.method === 'GET') {
    const { voidMapStore } = await import('./void-map-store.ts');
    const fileParam = url.searchParams.get('file') ?? undefined;
    const categoryParam = url.searchParams.get('category') ?? undefined;
    const limitParam = url.searchParams.get('limit');
    const entries = voidMapStore.query({
      filePath: fileParam,
      category: categoryParam,
      limit: limitParam ? parseInt(limitParam, 10) : undefined,
    });
    return jsonResponse({ entries, count: entries.length });
  }

  if (path === '/void-map/steering' && req.method === 'GET') {
    const { voidMapStore } = await import('./void-map-store.ts');
    const fileParam = url.searchParams.get('file') ?? undefined;
    return jsonResponse(voidMapStore.getSteeringVector(fileParam));
  }

  if (path === '/void-map/compact' && req.method === 'POST') {
    const { voidMapStore } = await import('./void-map-store.ts');
    const removed = voidMapStore.compact();
    return jsonResponse({ compacted: true, removedEntries: removed });
  }

  if (path === '/void-map/export' && req.method === 'POST') {
    const { exportForTraining } = await import('./void-map-export.ts');
    const body = (await req.json()) as {
      file_path?: string;
      category?: string;
    };
    const result = exportForTraining({
      filePath: body.file_path,
      category: body.category,
    });
    return jsonResponse(result);
  }

  if (path === '/void-map/export/records' && req.method === 'GET') {
    const { exportRecords } = await import('./void-map-export.ts');
    const fileParam = url.searchParams.get('file') ?? undefined;
    const categoryParam = url.searchParams.get('category') ?? undefined;
    const records = exportRecords({
      filePath: fileParam,
      category: categoryParam,
    });
    return jsonResponse({ records, count: records.length });
  }

  // Emotion profile endpoint
  if (path.startsWith('/emotion/profile') && req.method === 'GET') {
    const filePath = url.searchParams.get('file');
    if (!filePath)
      return jsonResponse({ error: 'file query param required' }, 400);
    const { analyzeCodeEmotion, routeByEmotion } = await import(
      './emotion-router.ts'
    );
    try {
      const { readFileSync } = await import('fs');
      const { resolve } = await import('path');
      const fullPath = resolve(
        process.env.AEON_ROOT || process.cwd(),
        filePath
      );
      const content = readFileSync(fullPath, 'utf-8');
      const profile = analyzeCodeEmotion(content);
      const route = routeByEmotion(profile);
      return jsonResponse({ profile, route });
    } catch (err) {
      return jsonResponse({ error: String(err) }, 500);
    }
  }

  // Engram store endpoints
  if (path === '/engram/status' && req.method === 'GET') {
    const { getEngramStore } = await import('./engram-store.ts');
    return jsonResponse(getEngramStore().getStatus());
  }

  if (path === '/engram/recall' && req.method === 'POST') {
    const { getEngramStore } = await import('./engram-store.ts');
    const body = (await req.json()) as { query?: string; top_k?: number };
    if (!body.query) return jsonResponse({ error: 'query is required' }, 400);
    const results = await getEngramStore().recall(body.query, body.top_k ?? 5);
    return jsonResponse({
      results: results.map((r) => ({ score: r.score, ...r.engram })),
    });
  }

  if (path === '/engram/remember' && req.method === 'POST') {
    const { getEngramStore } = await import('./engram-store.ts');
    const body = (await req.json()) as {
      type?: string;
      content?: string;
      file_path?: string;
    };
    if (!body.content)
      return jsonResponse({ error: 'content is required' }, 400);
    const engram = await getEngramStore().remember({
      type: (body.type ?? 'code-pattern') as
        | 'conversation-summary'
        | 'code-pattern'
        | 'user-preference'
        | 'file-relationship',
      content: body.content,
      filePath: body.file_path,
    });
    return jsonResponse({ remembered: true, engram });
  }

  if (path === '/engram/forget' && req.method === 'DELETE') {
    const { getEngramStore } = await import('./engram-store.ts');
    const id = url.searchParams.get('id');
    if (!id) return jsonResponse({ error: 'id query param required' }, 400);
    const removed = getEngramStore().forget(id);
    return jsonResponse({ forgotten: removed, id });
  }

  if (path === '/forge/events' && req.method === 'GET') {
    if (!forgeBridge) {
      return jsonResponse({ error: 'Forge bridge not initialized' }, 503);
    }
    // SSE endpoint streaming forge events to Zed in real time
    const encoder = new TextEncoder();
    let forgeHeartbeat: ReturnType<typeof setInterval> | null = null;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"type":"connected"}\n\n'));
        forgeHeartbeat = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(': heartbeat\n\n'));
          } catch {
            if (forgeHeartbeat) clearInterval(forgeHeartbeat);
          }
        }, 15_000);
      },
      cancel() {
        if (forgeHeartbeat) clearInterval(forgeHeartbeat);
      },
    });
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  // ==================== VFS (Phase 2) ====================

  if (path === '/vfs/mount' && req.method === 'POST') {
    if (!vfsBridge)
      return jsonResponse({ error: 'VFS bridge not initialized' }, 503);
    const body = (await req.json()) as {
      repoPath?: string;
      passphrase?: string;
    };
    if (!body.repoPath)
      return jsonResponse({ error: 'repoPath is required' }, 400);
    const mount = vfsBridge.mount(body.repoPath, body.passphrase);
    return jsonResponse({
      id: mount.id,
      fileCount: mount.files.size,
      mountedAt: mount.mountedAt,
    });
  }

  if (path.startsWith('/vfs/status/') && req.method === 'GET') {
    if (!vfsBridge)
      return jsonResponse({ error: 'VFS bridge not initialized' }, 503);
    const mountId = path.slice('/vfs/status/'.length);
    return jsonResponse(vfsBridge.getStatus(mountId));
  }

  if (path === '/vfs/mounts' && req.method === 'GET') {
    if (!vfsBridge)
      return jsonResponse({ error: 'VFS bridge not initialized' }, 503);
    return jsonResponse(
      vfsBridge.getMounts().map((m) => ({
        id: m.id,
        repoPath: m.repoPath,
        fileCount: m.files.size,
        peerCount: m.peers.size,
      }))
    );
  }

  if (path === '/vfs/tree' && req.method === 'GET') {
    if (vfsBridge) {
      const mounts = vfsBridge.getMounts();
      if (mounts.length > 0) {
        return jsonResponse({
          source: 'vfs',
          mounts: mounts.map((mount) => ({
            id: mount.id,
            repoPath: mount.repoPath,
            files: Array.from(mount.files.values())
              .map((file) => ({
                path: file.path,
                size: file.size,
                hash: file.hash,
                modifiedAt: file.modifiedAt,
              }))
              .sort((a, b) => a.path.localeCompare(b.path)),
          })),
        });
      }
    }

    return jsonResponse(buildLocalWorkspaceTree(url));
  }

  if (path === '/vfs/changes' && req.method === 'GET') {
    if (!vfsBridge)
      return jsonResponse({ error: 'VFS bridge not initialized' }, 503);
    const since = url.searchParams.get('since');
    return jsonResponse(
      vfsBridge.getChanges(since ? Number(since) : undefined)
    );
  }

  // ==================== Collaborative Editing (Phase 3) ====================

  if (path === '/collab/session' && req.method === 'POST') {
    if (!collabBridge)
      return deprecatedJsonResponse(
        { error: 'Collab bridge not initialized' },
        503
      );
    const body = (await req.json()) as { filePath?: string; name?: string };
    if (!body.filePath)
      return deprecatedJsonResponse({ error: 'filePath is required' }, 400);
    const session = collabBridge.createSession(body.filePath, body.name);
    return deprecatedJsonResponse({
      id: session.id,
      name: session.name,
      hostPeerId: session.hostPeerId,
      filePath: session.filePath,
      participants: Array.from(session.participants.values()),
    });
  }

  if (path.startsWith('/collab/join/') && req.method === 'POST') {
    if (!collabBridge)
      return deprecatedJsonResponse(
        { error: 'Collab bridge not initialized' },
        503
      );
    const sessionId = path.slice('/collab/join/'.length);
    const body = (await req.json()) as {
      peerId?: string;
      displayName?: string;
    };
    if (!body.peerId || !body.displayName) {
      return deprecatedJsonResponse(
        { error: 'peerId and displayName are required' },
        400
      );
    }
    const participant = collabBridge.joinSession(
      sessionId,
      body.peerId,
      body.displayName
    );
    if (!participant)
      return deprecatedJsonResponse({ error: 'Session not found' }, 404);
    return deprecatedJsonResponse(participant);
  }

  if (path === '/collab/presence' && req.method === 'POST') {
    if (!collabBridge)
      return deprecatedJsonResponse(
        { error: 'Collab bridge not initialized' },
        503
      );
    const body = (await req.json()) as CollabPresenceUpdate;
    collabBridge.updatePresence(body);
    return deprecatedJsonResponse({ updated: true });
  }

  if (path === '/collab/sessions' && req.method === 'GET') {
    if (!collabBridge)
      return deprecatedJsonResponse(
        { error: 'Collab bridge not initialized' },
        503
      );
    return deprecatedJsonResponse(
      collabBridge.listSessions().map((s) => ({
        id: s.id,
        name: s.name,
        filePath: s.filePath,
        participantCount: s.participants.size,
        lastActivity: s.lastActivity,
      }))
    );
  }

  if (path.startsWith('/collab/participants/') && req.method === 'GET') {
    if (!collabBridge)
      return deprecatedJsonResponse(
        { error: 'Collab bridge not initialized' },
        503
      );
    const sessionId = path.slice('/collab/participants/'.length);
    return deprecatedJsonResponse(collabBridge.getParticipants(sessionId));
  }

  // ==================== Kernel (Phase 4) ====================

  if (path === '/kernel/commands' && req.method === 'GET') {
    if (!kernelBridge)
      return jsonResponse({ error: 'Kernel bridge not initialized' }, 503);
    return jsonResponse(
      kernelBridge.listCommands().map((c) => ({
        id: c.id,
        label: c.label,
        description: c.description,
      }))
    );
  }

  if (path === '/kernel/execute' && req.method === 'POST') {
    if (!kernelBridge)
      return jsonResponse({ error: 'Kernel bridge not initialized' }, 503);
    const body = (await req.json()) as {
      commandId?: string;
      payload?: unknown;
    };
    if (!body.commandId)
      return jsonResponse({ error: 'commandId is required' }, 400);
    try {
      const result = await kernelBridge.executeCommand(
        body.commandId,
        body.payload
      );
      return jsonResponse({ success: true, result });
    } catch (err) {
      return jsonResponse({ success: false, error: String(err) }, 400);
    }
  }

  if (path === '/kernel/route' && req.method === 'POST') {
    if (!kernelBridge)
      return jsonResponse({ error: 'Kernel bridge not initialized' }, 503);
    const body = (await req.json()) as { task?: string; taskType?: string };
    if (!body.task) return jsonResponse({ error: 'task is required' }, 400);
    return jsonResponse(kernelBridge.routeTask(body.task, body.taskType));
  }

  if (path === '/kernel/daemons' && req.method === 'GET') {
    if (!kernelBridge)
      return jsonResponse({ error: 'Kernel bridge not initialized' }, 503);
    return jsonResponse(kernelBridge.getDaemonStatus());
  }

  if (path === '/kernel/plugins' && req.method === 'GET') {
    if (!kernelBridge)
      return jsonResponse({ error: 'Kernel bridge not initialized' }, 503);
    return jsonResponse(kernelBridge.getPlugins());
  }

  if (path === '/kernel/flight-log' && req.method === 'GET') {
    if (!kernelBridge)
      return jsonResponse({ error: 'Kernel bridge not initialized' }, 503);
    const limit = url.searchParams.get('limit');
    return jsonResponse(kernelBridge.getFlightLog(limit ? Number(limit) : 50));
  }

  if (path === '/kernel/deep-link' && req.method === 'POST') {
    if (!kernelBridge)
      return jsonResponse({ error: 'Kernel bridge not initialized' }, 503);
    const body = (await req.json()) as { url?: string };
    if (!body.url) return jsonResponse({ error: 'url is required' }, 400);
    const parsed = kernelBridge.parseDeepLink(body.url);
    if (!parsed) return jsonResponse({ error: 'Invalid deep link' }, 400);
    return jsonResponse(parsed);
  }

  // ==================== Capacitor (Phase 5) ====================

  if (path === '/capacitor/mount' && req.method === 'POST') {
    if (!capacitorBridge)
      return deprecatedJsonResponse(
        { error: 'Capacitor bridge not initialized' },
        503
      );
    const body = (await req.json()) as {
      path?: string;
      projection?: ProjectionType;
    };
    if (!body.path)
      return deprecatedJsonResponse({ error: 'path is required' }, 400);
    const mount = capacitorBridge.mount(body.path, body.projection);
    return deprecatedJsonResponse({
      id: mount.id,
      path: mount.path,
      projection: mount.projection,
    });
  }

  if (path.startsWith('/capacitor/layout/') && req.method === 'GET') {
    if (!capacitorBridge)
      return deprecatedJsonResponse(
        { error: 'Capacitor bridge not initialized' },
        503
      );
    const mountId = path.slice('/capacitor/layout/'.length);
    return deprecatedJsonResponse(capacitorBridge.getLayout(mountId));
  }

  if (path === '/capacitor/personalize' && req.method === 'POST') {
    if (!capacitorBridge)
      return deprecatedJsonResponse(
        { error: 'Capacitor bridge not initialized' },
        503
      );
    const body = (await req.json()) as {
      developerId?: string;
      preferences?: Record<string, unknown>;
      recentFiles?: string[];
      focusArea?: string;
    };
    if (!body.developerId)
      return deprecatedJsonResponse({ error: 'developerId is required' }, 400);
    capacitorBridge.personalize({
      developerId: body.developerId,
      preferences: body.preferences ?? {},
      recentFiles: body.recentFiles ?? [],
      focusArea: body.focusArea,
    });
    return deprecatedJsonResponse({ personalized: true });
  }

  if (path.startsWith('/capacitor/graph/') && req.method === 'GET') {
    if (!capacitorBridge)
      return deprecatedJsonResponse(
        { error: 'Capacitor bridge not initialized' },
        503
      );
    const mountId = path.slice('/capacitor/graph/'.length);
    return deprecatedJsonResponse(capacitorBridge.getClusters(mountId));
  }

  if (path === '/capacitor/project' && req.method === 'POST') {
    if (!capacitorBridge)
      return deprecatedJsonResponse(
        { error: 'Capacitor bridge not initialized' },
        503
      );
    const body = (await req.json()) as {
      mountId?: string;
      projection?: ProjectionType;
    };
    if (!body.mountId || !body.projection) {
      return deprecatedJsonResponse(
        { error: 'mountId and projection are required' },
        400
      );
    }
    capacitorBridge.setProjection(body.mountId, body.projection);
    return deprecatedJsonResponse({ projection: body.projection });
  }

  if (path === '/capacitor/index' && req.method === 'POST') {
    if (!capacitorBridge)
      return deprecatedJsonResponse(
        { error: 'Capacitor bridge not initialized' },
        503
      );
    const body = (await req.json()) as { mountId?: string; block?: CodeBlock };
    if (!body.mountId || !body.block) {
      return deprecatedJsonResponse(
        { error: 'mountId and block are required' },
        400
      );
    }
    capacitorBridge.indexBlock(body.mountId, body.block);
    return deprecatedJsonResponse({ indexed: true, blockId: body.block.id });
  }

  // ==================== Superinference 2.0 (Phase 6) ====================

  if (path === '/v1/superinference/preset' && req.method === 'POST') {
    const body = (await req.json()) as {
      preset?: string;
      messages?: Array<{ role: string; content: string }>;
      timeout_ms?: number;
      max_tokens?: number;
    };
    if (!body.preset) return jsonResponse({ error: 'preset is required' }, 400);
    const preset = getCompositionPreset(body.preset);
    if (!preset) {
      return jsonResponse(
        {
          error: `Unknown preset: ${body.preset}. Available: ${Object.keys(
            COMPOSITION_PRESETS
          ).join(', ')}`,
        },
        400
      );
    }
    const result = await superinferWithPreset(
      preset,
      (body.messages ?? []) as ChatCompletionRequest['messages'],
      { timeoutMs: body.timeout_ms, maxTokens: body.max_tokens }
    );
    return jsonResponse(result);
  }

  if (path === '/v1/superinference/presets' && req.method === 'GET') {
    return jsonResponse(
      Object.entries(COMPOSITION_PRESETS).map(([key, p]) => ({
        key,
        name: p.name,
        description: p.description,
        models: p.models,
        strategy: p.strategy,
      }))
    );
  }

  // ==================== Compute Market 2.0 (Phase 8) ====================

  if (path === '/market/status' && req.method === 'GET') {
    return jsonResponse(getMarketStatus());
  }

  // ==================== Ghostwriter CRDT (Zedge 3.0) ====================

  if (path === '/crdt/status' && req.method === 'GET') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    return jsonResponse(crdtBridge.getStatus());
  }

  if (path === '/crdt/open' && req.method === 'POST') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    const body = (await req.json()) as {
      path?: string;
      initialContent?: string;
    };
    if (!body.path) return jsonResponse({ error: 'path is required' }, 400);
    const handle = await crdtBridge.openFile(body.path, body.initialContent);
    return jsonResponse({
      path: handle.path,
      contentLength: handle.content.length,
      cursors: Array.from(handle.cursors.values()),
    });
  }

  if (path === '/crdt/close' && req.method === 'POST') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    const body = (await req.json()) as { path?: string };
    if (!body.path) return jsonResponse({ error: 'path is required' }, 400);
    crdtBridge.closeFile(body.path);
    return jsonResponse({ closed: true, path: body.path });
  }

  if (path === '/crdt/files' && req.method === 'GET') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    return jsonResponse(crdtBridge.getOpenFiles());
  }

  if (path === '/crdt/cursor' && req.method === 'POST') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    const body = (await req.json()) as {
      path?: string;
      line?: number;
      col?: number;
    };
    if (!body.path || body.line === undefined || body.col === undefined) {
      return jsonResponse({ error: 'path, line, and col are required' }, 400);
    }
    crdtBridge.updateCursor(body.path, body.line, body.col);
    return jsonResponse({ updated: true });
  }

  if (path === '/crdt/selection' && req.method === 'POST') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    const body = (await req.json()) as {
      path?: string;
      startLine?: number;
      startCol?: number;
      endLine?: number;
      endCol?: number;
    };
    if (
      !body.path ||
      body.startLine === undefined ||
      body.startCol === undefined ||
      body.endLine === undefined ||
      body.endCol === undefined
    ) {
      return jsonResponse(
        { error: 'path, startLine, startCol, endLine, endCol are required' },
        400
      );
    }
    crdtBridge.updateSelection(
      body.path,
      body.startLine,
      body.startCol,
      body.endLine,
      body.endCol
    );
    return jsonResponse({ updated: true });
  }

  if (path === '/crdt/cursors' && req.method === 'GET') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    const filePath = url.searchParams.get('path');
    if (!filePath)
      return jsonResponse({ error: 'path query param is required' }, 400);
    return jsonResponse(crdtBridge.getCursors(filePath));
  }

  if (path === '/crdt/diagnostics' && req.method === 'POST') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    const body = (await req.json()) as {
      path?: string;
      diagnostics?: Array<{
        filePath: string;
        line: number;
        column: number;
        severity: string;
        message: string;
        source: string;
      }>;
    };
    if (!body.path || !body.diagnostics) {
      return jsonResponse({ error: 'path and diagnostics are required' }, 400);
    }
    crdtBridge.shareDiagnostics(
      body.path,
      body.diagnostics as Parameters<typeof crdtBridge.shareDiagnostics>[1]
    );
    return jsonResponse({ shared: true, count: body.diagnostics.length });
  }

  if (path === '/crdt/diagnostics' && req.method === 'GET') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    const filePath = url.searchParams.get('path');
    if (!filePath)
      return jsonResponse({ error: 'path query param is required' }, 400);
    return jsonResponse(crdtBridge.getDiagnostics(filePath));
  }

  if (path === '/crdt/annotation' && req.method === 'POST') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    const body = (await req.json()) as {
      path?: string;
      blockId?: string;
      content?: string;
      type?: 'comment' | 'todo' | 'question' | 'suggestion';
      line?: number;
    };
    if (
      !body.path ||
      !body.blockId ||
      !body.content ||
      !body.type ||
      body.line === undefined
    ) {
      return jsonResponse(
        { error: 'path, blockId, content, type, and line are required' },
        400
      );
    }
    const annotation = crdtBridge.addAnnotation(body.path, {
      blockId: body.blockId,
      content: body.content,
      type: body.type,
      line: body.line,
    });
    return jsonResponse(annotation);
  }

  if (path === '/crdt/annotations' && req.method === 'GET') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    const filePath = url.searchParams.get('path');
    if (!filePath)
      return jsonResponse({ error: 'path query param is required' }, 400);
    return jsonResponse(crdtBridge.getAnnotations(filePath));
  }

  if (path === '/crdt/reading' && req.method === 'POST') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    const body = (await req.json()) as {
      path?: string;
      blockId?: string;
      timeSpentMs?: number;
    };
    if (!body.path || !body.blockId || !body.timeSpentMs) {
      return jsonResponse(
        { error: 'path, blockId, and timeSpentMs are required' },
        400
      );
    }
    crdtBridge.recordReading(body.path, body.blockId, body.timeSpentMs);
    return jsonResponse({ recorded: true });
  }

  if (path === '/crdt/emotion' && req.method === 'POST') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    const body = (await req.json()) as {
      path?: string;
      blockId?: string;
      emotion?: string;
      valence?: number;
      arousal?: number;
      dominance?: number;
      intensity?: number;
    };
    if (!body.path || !body.blockId || !body.emotion) {
      return jsonResponse(
        { error: 'path, blockId, and emotion are required' },
        400
      );
    }
    crdtBridge.tagEmotion(body.path, {
      blockId: body.blockId,
      emotion: body.emotion,
      valence: body.valence ?? 0,
      arousal: body.arousal ?? 0,
      dominance: body.dominance ?? 0,
      intensity: body.intensity ?? 0.5,
    });
    return jsonResponse({ tagged: true });
  }

  if (path === '/crdt/emotion' && req.method === 'GET') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    const filePath = url.searchParams.get('path');
    const blockId = url.searchParams.get('blockId');
    if (!filePath || !blockId) {
      return jsonResponse(
        { error: 'path and blockId query params are required' },
        400
      );
    }
    return jsonResponse(crdtBridge.getEmotionTags(filePath, blockId));
  }

  if (path === '/crdt/participants' && req.method === 'GET') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    return jsonResponse(crdtBridge.getParticipants());
  }

  if (path === '/crdt/undo' && req.method === 'POST') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    const body = (await req.json()) as { path?: string };
    if (!body.path) return jsonResponse({ error: 'path is required' }, 400);
    crdtBridge.undo(body.path);
    return jsonResponse({ undone: true });
  }

  if (path === '/crdt/snapshot' && req.method === 'GET') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    const filePath = url.searchParams.get('path');
    if (!filePath)
      return jsonResponse({ error: 'path query param is required' }, 400);
    const snapshot = crdtBridge.getSnapshot(filePath);
    if (!snapshot) return jsonResponse({ error: 'File not open' }, 404);
    return jsonResponse({ path: filePath, snapshot: Array.from(snapshot) });
  }

  if (path === '/crdt/state-vector' && req.method === 'GET') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    const filePath = url.searchParams.get('path');
    if (!filePath)
      return jsonResponse({ error: 'path query param is required' }, 400);
    const stateVector = crdtBridge.getStateVector(filePath);
    if (!stateVector) return jsonResponse({ error: 'File not open' }, 404);
    return jsonResponse({
      path: filePath,
      stateVector: Array.from(stateVector),
    });
  }

  if (path === '/crdt/ledger' && req.method === 'GET') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    return jsonResponse(crdtBridge.getReputationLedger());
  }

  if (path === '/crdt/contribute' && req.method === 'POST') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    const body = (await req.json()) as {
      peerId?: string;
      tokens?: number;
      requests?: number;
    };
    if (
      !body.peerId ||
      body.tokens === undefined ||
      body.requests === undefined
    ) {
      return jsonResponse(
        { error: 'peerId, tokens, and requests are required' },
        400
      );
    }
    crdtBridge.recordContribution(body.peerId, body.tokens, body.requests);
    return jsonResponse({ recorded: true });
  }

  if (path === '/crdt/redo' && req.method === 'POST') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    const body = (await req.json()) as { path?: string };
    if (!body.path) return jsonResponse({ error: 'path is required' }, 400);
    crdtBridge.redo(body.path);
    return jsonResponse({ redone: true });
  }

  // ==================== UCAN Invite/Join (Ghostwriter Phase 2) ====================

  if (path === '/crdt/invite' && req.method === 'POST') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    const body = (await req.json()) as {
      room?: string;
      mode?: string;
      ttlMs?: number;
    };
    if (!body.room) return jsonResponse({ error: 'room is required' }, 400);
    const mode = (body.mode ?? 'reviewMode') as ZedgeAccessMode;
    const status = crdtBridge.getStatus();
    const invite = generateInvite(status.peerId, body.room, mode, body.ttlMs);
    return jsonResponse(invite);
  }

  if (path === '/crdt/join' && req.method === 'POST') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    const body = (await req.json()) as { token?: string };
    if (!body.token) return jsonResponse({ error: 'token is required' }, 400);
    const payload = parseRoomUcan(body.token);
    if (!payload) return jsonResponse({ error: 'Invalid token' }, 400);
    if (isRoomUcanExpired(body.token))
      return jsonResponse({ error: 'Token expired' }, 401);
    return jsonResponse({
      joined: true,
      room: payload.room,
      capabilities: payload.capabilities,
    });
  }

  // ==================== Agent Participant (Ghostwriter Phase 3) ====================

  if (path === '/agent-participant/join' && req.method === 'POST') {
    if (!crdtBridge)
      return jsonResponse({ error: 'CRDT bridge not initialized' }, 503);
    const body = (await req.json()) as {
      agentId?: string;
      displayName?: string;
      model?: string;
      color?: string;
      mode?: AgentMode;
    };
    if (!body.agentId || !body.model) {
      return jsonResponse({ error: 'agentId and model are required' }, 400);
    }
    const mode = body.mode ?? 'review';
    const agent = new AgentParticipant(
      {
        agentId: body.agentId,
        displayName: body.displayName ?? `${body.model} (${mode})`,
        model: body.model,
        color: body.color ?? '',
        mode,
      },
      crdtBridge,
      ucanBridge ?? undefined
    );
    await agent.join();
    agentParticipants.set(body.agentId, agent);
    return jsonResponse(agent.getStatus());
  }

  if (path === '/agent-participant/leave' && req.method === 'POST') {
    const body = (await req.json()) as { agentId?: string };
    if (!body.agentId)
      return jsonResponse({ error: 'agentId is required' }, 400);
    const agent = agentParticipants.get(body.agentId);
    if (!agent) return jsonResponse({ error: 'Agent not found' }, 404);
    agent.leave();
    agentParticipants.delete(body.agentId);
    return jsonResponse({ left: true, agentId: body.agentId });
  }

  if (path === '/agent-participant/status' && req.method === 'GET') {
    const agentId = url.searchParams.get('agentId');
    if (agentId) {
      const agent = agentParticipants.get(agentId);
      if (!agent) return jsonResponse({ error: 'Agent not found' }, 404);
      return jsonResponse(agent.getStatus());
    }
    return jsonResponse(
      Array.from(agentParticipants.values()).map((a) => a.getStatus())
    );
  }

  if (path === '/agent-participant/open' && req.method === 'POST') {
    const body = (await req.json()) as {
      agentId?: string;
      path?: string;
      initialContent?: string;
    };
    if (!body.agentId || !body.path) {
      return jsonResponse({ error: 'agentId and path are required' }, 400);
    }
    const agent = agentParticipants.get(body.agentId);
    if (!agent) return jsonResponse({ error: 'Agent not found' }, 404);
    const state = await agent.openFile(body.path, body.initialContent);
    return jsonResponse(state);
  }

  if (path === '/agent-participant/read' && req.method === 'GET') {
    const agentId = url.searchParams.get('agentId');
    const filePath = url.searchParams.get('path');
    if (!agentId || !filePath) {
      return jsonResponse(
        { error: 'agentId and path query params are required' },
        400
      );
    }
    const agent = agentParticipants.get(agentId);
    if (!agent) return jsonResponse({ error: 'Agent not found' }, 404);
    const content = agent.readFile(filePath);
    if (content === null) return jsonResponse({ error: 'File not open' }, 404);
    return jsonResponse({ path: filePath, content });
  }

  if (path === '/agent-participant/insert' && req.method === 'POST') {
    const body = (await req.json()) as {
      agentId?: string;
      path?: string;
      offset?: number;
      text?: string;
    };
    if (
      !body.agentId ||
      !body.path ||
      body.offset === undefined ||
      !body.text
    ) {
      return jsonResponse(
        { error: 'agentId, path, offset, and text are required' },
        400
      );
    }
    const agent = agentParticipants.get(body.agentId);
    if (!agent) return jsonResponse({ error: 'Agent not found' }, 404);
    const ok = agent.insert(body.path, body.offset, body.text);
    return jsonResponse({ inserted: ok });
  }

  if (path === '/agent-participant/delete' && req.method === 'POST') {
    const body = (await req.json()) as {
      agentId?: string;
      path?: string;
      offset?: number;
      length?: number;
    };
    if (
      !body.agentId ||
      !body.path ||
      body.offset === undefined ||
      !body.length
    ) {
      return jsonResponse(
        { error: 'agentId, path, offset, and length are required' },
        400
      );
    }
    const agent = agentParticipants.get(body.agentId);
    if (!agent) return jsonResponse({ error: 'Agent not found' }, 404);
    const ok = agent.delete(body.path, body.offset, body.length);
    return jsonResponse({ deleted: ok });
  }

  if (path === '/agent-participant/replace' && req.method === 'POST') {
    const body = (await req.json()) as {
      agentId?: string;
      path?: string;
      offset?: number;
      length?: number;
      text?: string;
    };
    if (
      !body.agentId ||
      !body.path ||
      body.offset === undefined ||
      !body.length ||
      body.text === undefined
    ) {
      return jsonResponse(
        { error: 'agentId, path, offset, length, and text are required' },
        400
      );
    }
    const agent = agentParticipants.get(body.agentId);
    if (!agent) return jsonResponse({ error: 'Agent not found' }, 404);
    const ok = agent.replace(body.path, body.offset, body.length, body.text);
    return jsonResponse({ replaced: ok });
  }

  if (path === '/agent-participant/batch-edit' && req.method === 'POST') {
    const body = (await req.json()) as {
      agentId?: string;
      edits?: AgentEdit[];
    };
    if (!body.agentId || !body.edits?.length) {
      return jsonResponse({ error: 'agentId and edits are required' }, 400);
    }
    const agent = agentParticipants.get(body.agentId);
    if (!agent) return jsonResponse({ error: 'Agent not found' }, 404);
    const applied = agent.applyEdits(body.edits);
    return jsonResponse({ applied });
  }

  if (path === '/agent-participant/batch-replace' && req.method === 'POST') {
    const body = (await req.json()) as {
      agentId?: string;
      replacements?: AgentReplacement[];
    };
    if (!body.agentId || !body.replacements?.length) {
      return jsonResponse(
        { error: 'agentId and replacements are required' },
        400
      );
    }
    const agent = agentParticipants.get(body.agentId);
    if (!agent) return jsonResponse({ error: 'Agent not found' }, 404);
    const applied = agent.applyReplacements(body.replacements);
    return jsonResponse({ applied });
  }

  if (path === '/agent-participant/review' && req.method === 'POST') {
    const body = (await req.json()) as {
      agentId?: string;
      path?: string;
      line?: number;
      content?: string;
      type?: 'comment' | 'suggestion';
    };
    if (
      !body.agentId ||
      !body.path ||
      body.line === undefined ||
      !body.content
    ) {
      return jsonResponse(
        { error: 'agentId, path, line, and content are required' },
        400
      );
    }
    const agent = agentParticipants.get(body.agentId);
    if (!agent) return jsonResponse({ error: 'Agent not found' }, 404);
    if (body.type === 'suggestion') {
      agent.addSuggestion(body.path, body.line, body.content);
    } else {
      agent.addReviewComment(body.path, body.line, body.content);
    }
    return jsonResponse({ reviewed: true });
  }

  if (path === '/agent-participant/thinking' && req.method === 'POST') {
    const body = (await req.json()) as { agentId?: string; context?: string };
    if (!body.agentId)
      return jsonResponse({ error: 'agentId is required' }, 400);
    const agent = agentParticipants.get(body.agentId);
    if (!agent) return jsonResponse({ error: 'Agent not found' }, 404);
    agent.setThinking(body.context ?? '');
    return jsonResponse({ thinking: true });
  }

  if (path === '/agent-participant/undo' && req.method === 'POST') {
    const body = (await req.json()) as { agentId?: string; path?: string };
    if (!body.agentId || !body.path) {
      return jsonResponse({ error: 'agentId and path are required' }, 400);
    }
    const agent = agentParticipants.get(body.agentId);
    if (!agent) return jsonResponse({ error: 'Agent not found' }, 404);
    agent.undo(body.path);
    return jsonResponse({ undone: true });
  }

  if (path === '/agent-participant/redo' && req.method === 'POST') {
    const body = (await req.json()) as { agentId?: string; path?: string };
    if (!body.agentId || !body.path) {
      return jsonResponse({ error: 'agentId and path are required' }, 400);
    }
    const agent = agentParticipants.get(body.agentId);
    if (!agent) return jsonResponse({ error: 'Agent not found' }, 404);
    agent.redo(body.path);
    return jsonResponse({ redone: true });
  }

  // ==================== UCAN Auth (Ghostwriter Phase 2) ====================

  if (path === '/ucan/status' && req.method === 'GET') {
    if (!ucanBridge)
      return jsonResponse({ error: 'UCAN bridge not initialized' }, 503);
    return jsonResponse(ucanBridge.getStatus());
  }

  if (path === '/ucan/did' && req.method === 'GET') {
    if (!ucanBridge)
      return jsonResponse({ error: 'UCAN bridge not initialized' }, 503);
    return jsonResponse({
      did: ucanBridge.getDid(),
      publicKey: ucanBridge.getPublicKeyJwk(),
    });
  }

  if (path === '/ucan/issue' && req.method === 'POST') {
    if (!ucanBridge)
      return jsonResponse({ error: 'UCAN bridge not initialized' }, 503);
    const body = (await req.json()) as {
      audienceDid?: string;
      capabilities?: UcanCapability[];
      expirationSeconds?: number;
    };
    if (!body.audienceDid || !body.capabilities?.length) {
      return jsonResponse(
        { error: 'audienceDid and capabilities are required' },
        400
      );
    }
    const token = await ucanBridge.issueToken(
      body.audienceDid,
      body.capabilities,
      body.expirationSeconds
    );
    return jsonResponse({
      token: token.token,
      expiresAt: token.payload.exp * 1000,
    });
  }

  if (path === '/ucan/agent' && req.method === 'POST') {
    if (!ucanBridge)
      return jsonResponse({ error: 'UCAN bridge not initialized' }, 503);
    const body = (await req.json()) as {
      agentDid?: string;
      mode?: AgentMode;
      expirationSeconds?: number;
    };
    if (!body.agentDid || !body.mode) {
      return jsonResponse({ error: 'agentDid and mode are required' }, 400);
    }
    if (!['review', 'pair', 'autonomous'].includes(body.mode)) {
      return jsonResponse(
        { error: 'mode must be review, pair, or autonomous' },
        400
      );
    }
    const result = await ucanBridge.issueAgentToken(
      body.agentDid,
      body.mode,
      body.expirationSeconds
    );
    return jsonResponse({
      token: result.token,
      mode: result.mode,
      capabilities: result.payload.att,
      expiresAt: result.payload.exp * 1000,
    });
  }

  if (path === '/ucan/invite' && req.method === 'POST') {
    if (!ucanBridge)
      return jsonResponse({ error: 'UCAN bridge not initialized' }, 503);
    const body = (await req.json()) as {
      audienceDid?: string;
      path?: string;
      dirPath?: string;
      access?: 'read' | 'write' | 'read_write';
      expirationSeconds?: number;
      label?: string;
      open?: boolean;
    };
    const invite = body.open
      ? await ucanBridge.createOpenInvite({
          path: body.path,
          dirPath: body.dirPath,
          access: body.access,
          expirationSeconds: body.expirationSeconds,
        })
      : await ucanBridge.createInvite(body.audienceDid ?? 'did:key:*', {
          path: body.path,
          dirPath: body.dirPath,
          access: body.access,
          expirationSeconds: body.expirationSeconds,
          label: body.label,
        });
    return jsonResponse(invite);
  }

  if (path === '/ucan/verify' && req.method === 'POST') {
    if (!ucanBridge)
      return jsonResponse({ error: 'UCAN bridge not initialized' }, 503);
    const body = (await req.json()) as {
      token?: string;
      requiredCapabilities?: UcanCapability[];
    };
    if (!body.token) return jsonResponse({ error: 'token is required' }, 400);
    const result = await ucanBridge.verifyToken(
      body.token,
      body.requiredCapabilities
    );
    return jsonResponse(result);
  }

  if (path === '/ucan/grants' && req.method === 'GET') {
    if (!ucanBridge)
      return jsonResponse({ error: 'UCAN bridge not initialized' }, 503);
    return jsonResponse(ucanBridge.listGrants());
  }

  if (path.startsWith('/ucan/revoke/') && req.method === 'POST') {
    if (!ucanBridge)
      return jsonResponse({ error: 'UCAN bridge not initialized' }, 503);
    const grantId = path.slice('/ucan/revoke/'.length);
    const revoked = ucanBridge.revokeGrant(grantId);
    return jsonResponse({ revoked, grantId });
  }

  if (path === '/ucan/revoke-audience' && req.method === 'POST') {
    if (!ucanBridge)
      return jsonResponse({ error: 'UCAN bridge not initialized' }, 503);
    const body = (await req.json()) as { audienceDid?: string };
    if (!body.audienceDid)
      return jsonResponse({ error: 'audienceDid is required' }, 400);
    const count = ucanBridge.revokeAudience(body.audienceDid);
    return jsonResponse({ revoked: count, audienceDid: body.audienceDid });
  }

  if (path === '/ucan/revoke-mode' && req.method === 'POST') {
    if (!ucanBridge)
      return jsonResponse({ error: 'UCAN bridge not initialized' }, 503);
    const body = (await req.json()) as { mode?: AgentMode };
    if (!body.mode) return jsonResponse({ error: 'mode is required' }, 400);
    const count = ucanBridge.revokeMode(body.mode);
    return jsonResponse({ revoked: count, mode: body.mode });
  }

  return jsonResponse({ error: 'Not found' }, 404);
}

function requestPayloadToWebRequest(request: RequestPayload): Request {
  const host = request.headers.host ?? `localhost:${getCompanionPort()}`;
  const query = request.query ?? '';
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    headers.set(key, String(value));
  }

  const init: RequestInit = {
    method: request.method,
    headers,
  };
  if (
    request.method !== 'GET' &&
    request.method !== 'HEAD' &&
    request.body &&
    request.body.length > 0
  ) {
    init.body = new Blob([Uint8Array.from(request.body)]);
  }

  return new Request(`http://${host}${request.path}${query}`, init);
}

async function webResponseToPayload(
  response: Response
): Promise<ResponsePayload> {
  const headers = Object.fromEntries(response.headers.entries());
  const contentType = headers['content-type'] ?? headers['Content-Type'] ?? '';
  if (response.body && contentType.includes('text/event-stream')) {
    delete headers['content-length'];
    delete headers['Content-Length'];
    return {
      status: response.status,
      headers,
      body: response.body as unknown as ResponsePayload['body'],
    };
  }

  return {
    status: response.status,
    headers,
    body: response.body
      ? new Uint8Array(await response.arrayBuffer())
      : new Uint8Array(0),
  };
}

export const zedgeControlSurface: XGnosisControlSurface = {
  async handleRequest(request: RequestPayload) {
    if (request.path.startsWith('/.aeon/')) {
      return null;
    }

    const webRequest = requestPayloadToWebRequest(request);
    const webResponse = await handleWebRequest(webRequest);
    return await webResponseToPayload(webResponse);
  },
};

function createCompanionConfigSource(port: number): string {
  return `
http {
  server {
    listen ${port};
    server_name localhost 127.0.0.1 _;
    root /;
  }
}
`;
}

let nativeListenerCleanupRegistered = false;
let nativeListenerProcess: Bun.Subprocess | null = null;

function registerNativeListenerCleanup(): void {
  if (nativeListenerCleanupRegistered) {
    return;
  }

  nativeListenerCleanupRegistered = true;
  process.on('exit', () => {
    try {
      nativeListenerProcess?.kill();
    } catch {
      // Best effort shutdown
    }
  });
}

async function waitForListenerHealth(
  port: number,
  timeoutMs = 90_000
): Promise<void> {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(1_500),
      });
      if (response.ok) {
        return;
      }
    } catch {
      // Listener not ready yet.
    }

    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  throw new Error(`Listener on :${port} did not become healthy in time`);
}

async function startNativeProxyListener(
  publicPort: number,
  listenerConfig: ReturnType<typeof getZedgeConfig>['listener']
): Promise<void> {
  if (typeof Bun === 'undefined') {
    throw new Error('gnosis-uring proxy mode requires the Bun runtime');
  }

  const internalPort = listenerConfig.internalPort ?? publicPort;
  const internalServer = new XGnosisServer({
    configSource: createCompanionConfigSource(internalPort),
    controlSurfaces: [zedgeControlSurface],
    listenHostname: '127.0.0.1',
  });

  await internalServer.listen();

  const command = resolveGnosisUringCommand({
    port: publicPort,
    root: '/',
    threads: listenerConfig.threads,
    flowPort: listenerConfig.flowPort,
    useUring: listenerConfig.useUring,
    proxyAll: true,
    proxyUpstreamHost: '127.0.0.1',
    proxyUpstreamPort: internalPort,
  });

  registerNativeListenerCleanup();
  nativeListenerProcess = Bun.spawn([command.command, ...command.args], {
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  void nativeListenerProcess.exited.then((exitCode) => {
    if (nativeListenerProcess) {
      console.warn(
        `[zedge] gnosis-uring proxy exited with code ${exitCode} (${command.display})`
      );
      nativeListenerProcess = null;
    }
  });

  await waitForListenerHealth(publicPort);
  console.log(
    `[zedge] Companion sidecar v2.0 mounted on gnosis-uring:${publicPort} -> x-gnosis:127.0.0.1:${internalPort}`
  );
}

export async function startServer(): Promise<void> {
  const config = getZedgeConfig();
  const port = getCompanionPort();

  if (config.listener.mode === 'gnosis-uring-proxy') {
    try {
      await startNativeProxyListener(port, config.listener);
    } catch (error) {
      console.warn(
        `[zedge] Falling back to direct x-gnosis listener: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  if (!nativeListenerProcess) {
    const server = new XGnosisServer({
      configSource: createCompanionConfigSource(port),
      controlSurfaces: [zedgeControlSurface],
    });

    await server.listen();
    console.log(
      `[zedge] Companion sidecar v2.0 mounted on x-gnosis at http://localhost:${port}`
    );
  }

  // Auto-start skymesh bridge if enabled
  if (getZedgeConfig().skyMeshBridgeEnabled !== false) {
    const { startSkymeshBridge } = await import('./skymesh-bridge.ts');
    const cfg = getZedgeConfig();
    startSkymeshBridge({
      meshId:
        process.env.ZEDGE_SKYMESH_MESH_ID ??
        cfg.skyMeshId ??
        cfg.teamId ??
        'skymesh-global',
      bridgeToken:
        process.env.ZEDGE_SKYMESH_BRIDGE_TOKEN ?? cfg.skyMeshBridgeToken,
      models: cfg.computePool.allowedModels,
      port: cfg.port,
    });
  }

  // console.log(`[zedge] OpenAI-compatible API: http://localhost:${port}/v1`);
  console.log(
    `[zedge] Superinference: POST http://localhost:${port}/v1/superinference`
  );
  // console.log(`[zedge] Mesh: http://localhost:${port}/mesh/status`);
  // console.log(`[zedge] Skymesh: http://localhost:${port}/skymesh/status`);
  // console.log(`[zedge] Teams: http://localhost:${port}/teams/status`);
  // console.log(`[zedge] Agent: POST http://localhost:${port}/agent/session`);
  // console.log(`[zedge] Forge: http://localhost:${port}/forge/status`);
  // console.log(`[zedge] Health: http://localhost:${port}/health`);
  // console.log(`[zedge] Ghostwriter CRDT: http://localhost:${port}/crdt/status`);
  // console.log(`[zedge] Ghostwriter UCAN: http://localhost:${port}/ucan/status`);
}
