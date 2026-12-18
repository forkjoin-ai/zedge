/**
 * Ken — the offline, corpus-first model lane for the Zedge companion.
 *
 * KEN.md's claim is that most answers do not need a model: they need a bounded
 * loop over things we already proved, wrote down, or measured. This bridge is
 * the host side of that loop for zedge. It owns a resident `ken --serve`
 * process (one startup per companion, not per question), sends it one JSON
 * request per turn, and maps the two honest verdicts into the OpenAI chat
 * contract:
 *
 * - `speak`  -> an answer with the source and Lean carriers Ken cited;
 * - `confess` -> an abstain/decline that carries the horizon it reached.
 *
 * A confession is never laundered into an answer. The one additional verdict,
 * `ken.toolcall.v1`, is the `escalate` arm: Ken asks the host for one read-only
 * observation (a file, a search, a kernel check) and the host executes it.
 *
 * Everything here is local and offline. No cloud, no BYOK, no network client.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { dirname, join, resolve } from 'path';
import { createInterface } from 'readline';
import { fileURLToPath } from 'url';

export const KEN_MODEL_ID = 'ken';
export const KEN_STRICT_MODEL_ID = 'ken-strict';

/** True for the ids this bridge serves. `ken-strict` never escalates. */
export function isKenModel(modelId: string): boolean {
  const id = modelId.trim().toLowerCase();
  return id === KEN_MODEL_ID || id === KEN_STRICT_MODEL_ID || id === 'ken-local';
}

export function isKenStrictModel(modelId: string): boolean {
  return modelId.trim().toLowerCase() === KEN_STRICT_MODEL_ID;
}

/** `ZEDGE_KEN=0` turns the lane off without a code change. */
export function isKenEnabled(): boolean {
  const value = process.env.ZEDGE_KEN?.trim().toLowerCase();
  return value !== '0' && value !== 'false' && value !== 'off';
}

export interface KenToll {
  chambers: number;
  admitted: number;
  bules: number;
}

export interface KenMind {
  verdict?: number;
  shape?: string;
  before?: number;
  after?: number;
  shadow?: number;
  laws?: number;
  reflects?: number;
  trace?: number[];
}

export interface KenSpeakReply {
  schema: 'ken.reply.v1';
  query: string;
  verdict: 'speak';
  source: string;
  carriers: string[];
  text: string;
  toll: KenToll;
  address?: string;
  frame?: string;
  cache?: string;
  opening?: string;
  shape?: string;
  mind?: KenMind;
}

export interface KenConfessReply {
  schema: 'ken.reply.v1';
  query: string;
  verdict: 'confess';
  reason: string;
  horizon: string | null;
  toll: KenToll;
  address?: string;
  frame?: string;
  cache?: string;
  opening?: string;
  shape?: string;
  mind?: KenMind;
}

export type KenReply = KenSpeakReply | KenConfessReply;

export interface KenToolCallReply {
  schema: 'ken.toolcall.v1';
  query: string;
  verdict: 'call';
  tool: string;
  axis: string;
  arguments: Record<string, string>;
  witness: string;
}

export interface KenToolDeclineReply {
  schema: 'ken.toolcall.v1';
  query: string;
  verdict: 'decline';
  reason: string;
}

export type KenToolPlan = KenToolCallReply | KenToolDeclineReply;

/** The shape zedge accepts for tool manifests (OpenAI or flat). */
export interface KenToolSpec {
  name: string;
  description?: string;
  parameters?: Record<string, unknown> | string[];
}

export interface KenAskOptions {
  /** Offered capabilities. When present Ken may answer with a tool call. */
  tools?: KenToolSpec[];
  /** Ask for a tool call rather than an answer. Implied by `tools`. */
  toolCall?: boolean;
  /** Per-turn deadline; Ken's own chain limit is 20 s. */
  timeoutMs?: number;
  /** Bypass the thought cache (measurement runs). */
  noCache?: boolean;
  /** Spans the editor already knows; sent out of band (`--serve` `refs`). */
  refs?: string[];
  /** Base for relative refs, inside Ken's root (the editor workspace). */
  cwd?: string;
}

export interface KenAvailability {
  available: boolean;
  binary?: string;
  root?: string;
  reason?: string;
}

/** Walks up from a starting directory looking for the monorepo root. */
function findRoot(start: string): string | undefined {
  let dir = resolve(start);
  for (let depth = 0; depth < 12; depth += 1) {
    if (existsSync(join(dir, 'open-source/gnosis/gnosis-ken'))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/** The installed `ken` binary: env, repo `.bin/ken`, then PATH name. */
export function kenBinaryPath(): string | undefined {
  const explicit = process.env.KEN_BIN?.trim();
  if (explicit) return explicit;
  const root = kenRootPath();
  if (root) {
    for (const repoBin of [join(root, '.bin/ken.exe'), join(root, '.bin/ken')]) {
      if (existsSync(repoBin)) return repoBin;
    }
  }
  // `ken` on PATH: the spawn will fail loudly if it is not there.
  return 'ken';
}

/** The monorepo root Ken indexes. Env first, then a walk from the caller. */
export function kenRootPath(): string | undefined {
  const explicit = process.env.KEN_ROOT?.trim();
  if (explicit) return resolve(explicit.replace(/^~(?=$|\/)/, homedir()));
  let dir: string;
  try {
    dir = dirname(fileURLToPath(import.meta.url));
  } catch {
    dir = process.cwd();
  }
  return findRoot(process.cwd()) ?? findRoot(dir);
}

interface Pending {
  line: string;
  resolve: (value: { code: number; stdout: string; stderr: string }) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * One resident Ken. Requests are serialized because `ken --serve` answers one
 * line at a time; a burst queues instead of interleaving bytes on stdout.
 */
class KenResident {
  private child: ChildProcessWithoutNullStreams | null = null;
  private queue: Pending[] = [];
  private inFlight: Pending | null = null;
  private readonly binary: string;
  private readonly root: string;
  private stderrTail = '';
  private lastFailure: string | undefined;

  constructor(binary: string, root: string) {
    this.binary = binary;
    this.root = root;
  }

  /** Start loading the corpus now so the first question is not the cold start. */
  warm(): void {
    this.start();
  }

  private start(): void {
    if (this.child) return;
    const args = ['--serve', '--json', '--root', this.root];
    // Ken's default moonshine path is `<root>/.bin/moonshine`; on Windows the
    // real executable carries `.exe`, so pass the resolved path explicitly.
    const moonshine = [join(this.root, '.bin/moonshine.exe'), join(this.root, '.bin/moonshine')]
      .find((candidate) => existsSync(candidate));
    if (moonshine) args.push('--moonshine', moonshine);
    const child = spawn(this.binary, args, {
      cwd: this.root,
      env: {
        ...process.env,
        // Ken's snapshot cache is keyed off HOME; Windows shells often omit it.
        HOME: process.env.HOME ?? homedir(),
        KEN_CHAIN: '1',
        // Windows has no native Ken mind build here; the external monster is a
        // POSIX script, so keep the deterministic chambers and Moonshine chain
        // answering instead of failing with a Win32 exec error.
        ...(process.platform === 'win32' ? { KEN_MIND: 'off' } : {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => this.onLine(line));
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-2000);
    });
    child.on('error', (error) => this.onExit(`spawn: ${error.message}`));
    child.on('exit', (code) => this.onExit(`exit ${code ?? 'signal'}`));
  }

  private onLine(line: string): void {
    const pending = this.inFlight;
    this.inFlight = null;
    if (pending) {
      clearTimeout(pending.timer);
      try {
        const parsed = JSON.parse(line) as {
          code?: number;
          stdout?: string;
          stderr?: string;
        };
        pending.resolve({
          code: typeof parsed.code === 'number' ? parsed.code : 1,
          stdout: parsed.stdout ?? '',
          stderr: parsed.stderr ?? '',
        });
      } catch {
        pending.reject(new Error(`ken: unparsable envelope: ${line.slice(0, 120)}`));
      }
    }
    this.next();
  }

  private onExit(reason: string): void {
    this.lastFailure = reason;
    const pending = this.inFlight;
    this.inFlight = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(
        new Error(
          `ken: resident stopped (${reason})${this.stderrTail ? `: ${this.stderrTail.trim().split('\n').slice(-1)[0]}` : ''}`,
        ),
      );
    }
    // Every queued request would hang on a dead process; fail them now.
    for (const queued of this.queue.splice(0)) {
      clearTimeout(queued.timer);
      queued.reject(new Error('ken: resident stopped before the request ran'));
    }
    this.child = null;
  }

  private next(): void {
    if (this.inFlight || this.queue.length === 0) return;
    this.start();
    const child = this.child;
    if (!child) {
      this.onExit('could not start');
      return;
    }
    const pending = this.queue.shift()!;
    this.inFlight = pending;
    child.stdin.write(`${pending.line}\n`, (error) => {
      if (error) {
        this.inFlight = null;
        clearTimeout(pending.timer);
        pending.reject(new Error(`ken: write failed: ${error.message}`));
        this.next();
      }
    });
  }

  request(payload: Record<string, unknown>, timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
    const line = JSON.stringify(payload);
    return new Promise((resolvePromise, rejectPromise) => {
      const pending: Pending = {
        line,
        resolve: resolvePromise,
        reject: rejectPromise,
        timer: setTimeout(() => {
          // A turn that outlived its deadline must not corrupt the next one:
          // kill the resident so the queued request starts a fresh process.
          if (this.inFlight === pending) {
            this.inFlight = null;
            this.child?.kill('SIGKILL');
            this.child = null;
          }
          rejectPromise(new Error(`ken: timed out after ${timeoutMs} ms`));
          this.next();
        }, timeoutMs),
      };
      this.queue.push(pending);
      this.next();
    });
  }

  dispose(): void {
    this.child?.kill('SIGTERM');
    this.child = null;
  }

  get failure(): string | undefined {
    return this.lastFailure;
  }
}

let resident: KenResident | null = null;

function getResident(binary: string, root: string): KenResident {
  if (!resident) resident = new KenResident(binary, root);
  return resident;
}

/** Pre-loads the resident Ken corpus in the background when a binary is present. */
export function warmKenResident(): void {
  const availability = kenAvailability();
  if (!availability.available || !availability.binary || !availability.root) return;
  try {
    getResident(availability.binary, availability.root).warm();
  } catch {
    // A missing or broken binary is a fall-through, never a companion failure.
  }
}

/**
 * Runs the pure deterministic Moonshine oracle (`--oracle-only` chain) in a
 * one-shot child. It loads no Lean corpus, so it answers arithmetic, units,
 * combinatorics, facts and wiki topics in a few hundred milliseconds and never
 * competes with the heavy Ken resident. Returns null on a miss or timeout so
 * the caller can fall through to Ken and then the model ladder.
 */
let oracleQueue: Promise<void> = Promise.resolve();

/**
 * Serializes oracle probes. Each Moonshine process carries a large binary;
 * letting several Agent Panel retries spawn at once causes CPU/memory thrash
 * and makes every request look hung. One at a time keeps them fast.
 */
export async function askMoonshineOracle(
  question: string,
  timeoutMs = 15_000,
): Promise<{ text: string; source: string } | null> {
  const previous = oracleQueue;
  let release!: () => void;
  oracleQueue = new Promise<void>((resolvePromise) => {
    release = resolvePromise;
  });
  await previous;
  try {
    return await runMoonshineOracle(question, timeoutMs);
  } finally {
    release();
  }
}

async function runMoonshineOracle(
  question: string,
  timeoutMs = 15_000,
): Promise<{ text: string; source: string } | null> {
  const root = kenRootPath();
  if (!root) return null;
  const bin = [join(root, '.bin/moonshine.exe'), join(root, '.bin/moonshine')].find(
    (candidate) => existsSync(candidate),
  );
  if (!bin) return null;
  // Moonshine's oracle accepts `wiki:<slug>` but treats `wiki/<slug>` as a
  // script path. Normalize the user-facing wiki forms before spawning.
  let oracleQuestion = question.trim();
  const wiki = oracleQuestion.match(/^(?:\/?wiki(?:\s+|\/|:)|slug:)\s*(.+)$/i);
  if (wiki) oracleQuestion = `wiki:${wiki[1].trim()}`;
  return await new Promise((resolvePromise) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const finish = (value: { text: string; source: string } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(value);
    };
    const child = spawn(bin, ['-c', oracleQuestion], {
      cwd: root,
      env: {
        ...process.env,
        HOME: process.env.HOME ?? homedir(),
        MOONSHINE_ORACLE_ONLY: '1',
        MOONSHINE_ORACLE_TRACE: '1',
        KEN_CHAIN: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // best effort
      }
      finish(null);
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => {
      const text = stdout.trim();
      if (code !== 0 || !text) {
        finish(null);
        return;
      }
      const hit = stderr.match(/\[oracle\]\s+([^:\n]+): hit/);
      finish({ text, source: hit ? `moonshine:${hit[1]}` : 'moonshine' });
    });
  });
}

/** Shuts the resident down (tests and companion restart). */
export function disposeKenResident(): void {
  resident?.dispose();
  resident = null;
}

/** Whether a usable binary and corpus root were found. */
export function kenAvailability(): KenAvailability {
  const binary = kenBinaryPath();
  const root = kenRootPath();
  if (!root) {
    return { available: false, reason: 'no monorepo root with open-source/gnosis/gnosis-ken' };
  }
  if (!binary) {
    return { available: false, root, reason: 'no ken binary' };
  }
  if (binary !== 'ken' && !existsSync(binary)) {
    return { available: false, binary, root, reason: 'ken binary is not executable/present' };
  }
  return { available: true, binary, root };
}

function parseReply(stdout: string): KenReply | KenToolPlan | null {
  const line = stdout
    .split('\n')
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate.startsWith('{'));
  if (!line) return null;
  try {
    const value = JSON.parse(line) as { schema?: string };
    if (value.schema === 'ken.reply.v1' || value.schema === 'ken.toolcall.v1') {
      return value as KenReply | KenToolPlan;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Asks Ken one question. Returns `null` when the lane cannot run, so callers
 * fall through to the model ladder instead of turning a missing binary into a
 * broken editor.
 */
export async function askKen(
  question: string,
  options: KenAskOptions = {},
): Promise<KenReply | KenToolPlan | null> {
  const text = question.trim();
  if (text.length === 0) return null;
  const availability = kenAvailability();
  if (!availability.available || !availability.binary || !availability.root) {
    return null;
  }
  const payload: Record<string, unknown> = { q: text };
  if (options.tools && options.tools.length > 0) {
    payload.tools = options.tools;
    payload.mode = options.toolCall === false ? 'ask' : 'tool-call';
  } else if (options.toolCall) {
    payload.mode = 'tool-call';
  }
  if (options.noCache) payload.no_cache = true;
  if (options.refs && options.refs.length > 0) payload.refs = options.refs.slice(0, 8);
  if (options.cwd) payload.cwd = options.cwd;
  const timeoutMs = options.timeoutMs ?? 25_000;
  try {
    const residentClient = getResident(availability.binary, availability.root);
    const envelope = await residentClient.request(payload, timeoutMs);
    const parsed = parseReply(envelope.stdout);
    if (parsed) return parsed;
    if (envelope.code === 1) {
      return null;
    }
    return null;
  } catch {
    // A resident that died is restarted on the next request; a broken lane is
    // a fall-through, never a hard failure.
    disposeKenResident();
    return null;
  }
}

/** The text of one chat message, whether it is a string or typed parts. */
function messageText(message: { content: unknown }): string {
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) =>
        part && typeof part === 'object' && 'text' in part
          ? String((part as { text?: unknown }).text ?? '')
          : '',
      )
      .join('\n');
  }
  return '';
}

/** One path-shaped `@reference` in a turn, or undefined. */
function referenceToken(raw: string): string | undefined {
  const t = raw
    .replace(/^[([{"'`]+/, '')
    .replace(/[)\]}",;?!.`]+$/, '');
  if (!t.startsWith('@')) return undefined;
  const ref = t.slice(1).replace(/[.,;]+$/, '');
  const base = ref.split(/[:#]/)[0];
  // An email or a mention (`@team@example.com`, `@alice`) is not a file.
  if (!base || base.includes('@')) return undefined;
  const hasExtension = /\.[A-Za-z0-9]{1,8}$/.test(base);
  if (!base.includes('/') && !hasExtension) return undefined;
  return ref;
}

/** Does the turn point at material (an `@path` or a fenced block)? */
export function kenPointedAtMaterial(text: string): boolean {
  if (text.includes('```')) return true;
  return text.split(/\s+/).some((raw) => referenceToken(raw) !== undefined);
}

/**
 * References the editor already holds. A system prompt, an earlier turn, or a
 * pasted diagnostic may name the file the last question is about; sending them
 * as `refs` gives Ken the bytes without rewriting the question. Deduped, capped
 * at the resolver's budget, and never a bare `@name` handle (an email or a
 * mention is not a file).
 */
export function kenAmbientRefs(
  messages: Array<{ role: string; content: unknown }>,
): string[] {
  const out: string[] = [];
  for (const message of messages) {
    for (const raw of messageText(message).split(/\s+/)) {
      const ref = referenceToken(raw);
      if (ref && !out.includes(ref) && out.length < 8) out.push(ref);
    }
  }
  return out;
}

/**
 * Deterministic calculator/equation shape: a short expression over numbers,
 * single-letter variables, operators, parentheses and `=`. Ken's oracle chain
 * (calc -> autosolve -> fact tiers -> wiki) answers these before any model is
 * called, including bare forms like `1+1=` and `n+4=27`.
 */
export function kenMathShaped(text: string): boolean {
  const trimmed = text.trim().replace(/\?+$/, '').trim();
  if (trimmed.length === 0 || trimmed.length > 160) return false;
  if (!/[0-9]/.test(trimmed)) return false;
  if (!/^[0-9a-zA-Z\s+\-*/^().,=×÷!%]+$/.test(trimmed)) return false;
  const words = trimmed.toLowerCase().match(/[a-z]+/g) ?? [];
  const allowed = new Set([
    'x', 'y', 'z', 'n', 'a', 'b', 'c',
    'what', 'is', 'are', 'solve', 'find', 'calculate', 'compute', 'evaluate',
    'plus', 'minus', 'times', 'divided', 'by', 'over', 'equal', 'equals',
    'squared', 'cubed', 'choose', 'ncr', 'mod', 'of', 'factorial', 'percent',
    'fib', 'fibonacci', 'powmod', 'sumsq', 'sumcubes', 'geof',
  ]);
  if (!words.every((word) => allowed.has(word))) return false;
  const hasOperator = /[+\-*/^=×÷!%]/.test(trimmed);
  const hasMathWord = /\b(choose|ncr|mod|fib|fibonacci|powmod|sumsq|sumcubes|geof)\b/i.test(trimmed);
  const isFunctionCall = /^[a-z]+\s*\(/.test(trimmed.toLowerCase());
  const isCombinationInfix = /\d\s*(?:c|choose)\s*\d/i.test(trimmed);
  return hasOperator || hasMathWord || isFunctionCall || isCombinationInfix;
}

/**
 * Deterministic question-shape gate. Ken answers a question, not a task
 * instruction. Ambient context no longer disqualifies a turn: earlier messages
 * are passed to Ken as `refs` (`kenAmbientRefs`), and only the last user turn is
 * judged. A turn that points at material (`@path`, a fenced block) may carry
 * code and be longer; a plain chat turn must still be a short question.
 */
export function kenQuestionShaped(
  messages: Array<{ role: string; content: unknown }>,
): boolean {
  const lastUser = [...messages].reverse().find((message) => message.role === 'user');
  if (!lastUser) return false;
  const text = messageText(lastUser).trim();
  if (text.length < 3) return false;
  const pointed = kenPointedAtMaterial(text);
  // A conversation is only Ken's when it carries material. A bare follow-up
  // ("and why?") refers to a passage Ken was not given, so it stays a model turn.
  const nonSystem = messages.filter((message) => message.role !== 'system');
  if (nonSystem.length !== 1 && !pointed && kenAmbientRefs(messages).length === 0) {
    return false;
  }
  const limit = pointed ? 16 * 1024 : 400;
  if (text.length > limit) return false;
  const lower = text.toLowerCase();
  // Task-shaped instructions are the model lane's job, unless the caller
  // pointed at material ("review @src/lib.rs") and asked a lookup.
  if (!pointed && /^(you are|act as|write|implement|refactor|fix|create|add|remove|update|delete|install|run|build|deploy|commit|push|review|summarize this|translate)\b/.test(lower)) {
    return false;
  }
  if (!pointed && (lower.includes('diff --git') || lower.includes('function ') || lower.includes('import '))) {
    return false;
  }
  const questionWord =
    /^(what|who|where|when|why|which|whose|whom|how|is|are|was|were|can|could|does|do|did|define|explain|tell me about|give me)\b/.test(
      lower,
    );
  const hasQuestionMark = text.endsWith('?');
  const namesALookup = /\b(where is|where's|where are|find|locate|search for)\b/.test(lower);
  const looksLikeWikiSlug =
    !/\s/.test(text) && /^[A-Za-z0-9][A-Za-z0-9._:\/-]{1,120}$/.test(text);
  const explicitWiki = /^(wiki:|\/wiki\s|wiki\s|slug:|fp:|fp48:)/i.test(text);
  const shaped =
    questionWord || hasQuestionMark || namesALookup || kenMathShaped(text) ||
    looksLikeWikiSlug || explicitWiki;
  if (pointed && !shaped) {
    // A material turn may also be an instruction: "read @x", "explain @x", or
    // just the reference itself.
    return text.startsWith('@') || /^(explain|read|show|open|summarize|summarise|review)\b/.test(lower);
  }
  return shaped;
}

/** Renders a confession honestly: reason first, then the horizon it reached. */
export function kenConfessionText(reply: KenConfessReply): string {
  const reason = reply.reason || 'unknown';
  const lines = [`That's beyond my ken (${reason}).`];
  if (reply.horizon) {
    lines.push('', `Horizon: ${reply.horizon}`);
  }
  return lines.join('\n');
}

/** Renders a speak reply, keeping the provenance footer in the log only. */
export function kenSpeakText(reply: KenSpeakReply): string {
  return reply.text.replace(/\n+$/, '');
}
