import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const KNOT_URL =
  'https://edgework-web.taylorbuley.workers.dev/api/v1/r2/distributed-inference/models/qwen35-4b-uncensored-q4km.knot';
const TOKENIZER_URL =
  'https://edgework-web.taylorbuley.workers.dev/api/v1/r2/distributed-inference/models/qwen35-4b-uncensored-tokenizer.gguf';
const MODEL_ID = 'qwen35-4b-uncensored';

function repoRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '../../../..');
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port =
        typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

async function waitFor(
  check: () => Promise<boolean>,
  timeoutMs: number
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
}

async function tokenizerPath(): Promise<string> {
  const target = join(
    homedir(),
    '.edgework',
    'tokenizers',
    MODEL_ID,
    'qwen35-4b-uncensored-tokenizer.gguf'
  );
  if (existsSync(target)) return target;
  mkdirSync(dirname(target), { recursive: true });
  const response = await fetch(TOKENIZER_URL);
  if (!response.ok) {
    throw new Error('tokenizer download failed: HTTP ' + response.status);
  }
  writeFileSync(target, Buffer.from(await response.arrayBuffer()));
  return target;
}

export function isQwenLaneProvisioned(): boolean {
  if (process.env.ZEDGE_QWEN_PROVISIONED === '1') return true;
  if (!qwenLaneRequested()) return false;
  try {
    const file = join(homedir(), '.edgework', 'zedge-qwen-lane.json');
    return existsSync(file);
  } catch {
    return false;
  }
}

export function qwenLaneRequested(): boolean {
  if (process.env.ZEDGE_QWEN_AUTO === '0') return false;
  return (
    (process.env.ZEDGE_MODELS ?? '').includes(MODEL_ID) ||
    (process.env.ZEDGE_MOONSHINE_MODEL ?? '').includes(MODEL_ID)
  );
}

/** Auto-provision the local qwen35 station + shim on collision-free ports. */
export async function maybeProvisionQwenLane(force = false): Promise<void> {
  if (!qwenLaneRequested()) return;
  if (process.env.ZEDGE_QWEN_PROVISIONED === '1' && !force) return;

  // A restarted child must reuse the persisted lane instead of provisioning a
  // second station and delaying the HTTP listener by minutes.
  if (!force) try {
    const file = join(homedir(), '.edgework', 'zedge-qwen-lane.json');
    if (existsSync(file)) {
      const lane = JSON.parse(readFileSync(file, 'utf8')) as {
        stationUrl?: string;
        shimUrl?: string;
      };
      if (lane.stationUrl && lane.shimUrl) {
        const [station, shim] = await Promise.all([
          fetch(lane.stationUrl + '/health', {
            signal: AbortSignal.timeout(2000),
          }).catch(() => null),
          fetch(lane.shimUrl + '/v1/models', {
            signal: AbortSignal.timeout(2000),
          }).catch(() => null),
        ]);
        if (station?.ok && shim?.ok) {
          process.env.ZEDGE_FAT_STATION_URL = lane.stationUrl;
          process.env.ZEDGE_FORKJOIN_URL = lane.shimUrl;
          process.env.ZEDGE_MOONSHINE_URL = lane.shimUrl;
          process.env.ZEDGE_MOONSHINE_MODEL = MODEL_ID;
          process.env.ZEDGE_QWEN_PROVISIONED = '1';
          console.log('[zedge:qwen] reusing provisioned lane ' + lane.shimUrl);
          return;
        }
      }
    }
  } catch {
    // fall through to provisioning
  }

  const root = repoRoot();
  const stationBin =
    process.env.ZEDGE_FAT_STATION_BIN ??
    join(
      root,
      'open-source/gnosis/distributed-inference/target/release/fat-station'
    );
  if (!existsSync(stationBin)) {
    console.warn('[zedge:qwen] fat-station binary missing at ' + stationBin);
    return;
  }

  const tokenizer = await tokenizerPath();
  const stationPort = await freePort();
  const shimPort = await freePort();
  const stationUrl = 'http://127.0.0.1:' + stationPort;
  const shimUrl = 'http://127.0.0.1:' + shimPort;

  const station = spawn(
    stationBin,
    [
      '--knot',
      KNOT_URL,
      '--port',
      String(stationPort),
      '--role',
      'both',
      '--layers',
      '0..32',
    ],
    {
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        TOKENIZER_GGUF_URL: TOKENIZER_URL,
        KNOT_HTTP_TENSOR_CACHE_CAPACITY: '512',
        KNOT_HTTP_TENSOR_CACHE_BYTES: '4294967296',
        KNOT_HTTP_PREFETCH_RESIDENT: '1',
      },
    }
  );
  station.unref();

  const stationReady = await waitFor(async () => {
    try {
      const response = await fetch(stationUrl + '/health', {
        signal: AbortSignal.timeout(2000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }, 240_000);
  if (!stationReady) {
    console.warn('[zedge:qwen] station did not become healthy');
    return;
  }

  const tsx = join(root, 'node_modules/tsx/dist/cli.mjs');
  const server = join(
    root,
    'open-source/gnosis/distributed-inference-host/src/bin/openai-server.ts'
  );
  if (!existsSync(tsx) || !existsSync(server)) {
    console.warn('[zedge:qwen] shim runtime missing');
    return;
  }

  const shim = spawn(
    process.execPath,
    [tsx, server],
    {
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        PORT: String(shimPort),
        FAT_STATION_URL: stationUrl,
        MODEL_NAME: MODEL_ID,
        MODEL_ALIASES: 'gnosis-local,' + MODEL_ID,
        AGENTIC: '0',
        MOONSHINE_MAX_PROMPT_TOKENS: '8192',
        TOKENIZER_GGUF_PATH: tokenizer,
      },
    }
  );
  shim.unref();

  const shimReady = await waitFor(async () => {
    try {
      const response = await fetch(shimUrl + '/v1/models', {
        signal: AbortSignal.timeout(2000),
      });
      if (!response.ok) return false;
      const body = (await response.json()) as { data?: Array<{ id?: string }> };
      return (body.data ?? []).some((model) => model.id === MODEL_ID);
    } catch {
      return false;
    }
  }, 180_000);
  if (!shimReady) {
    console.warn('[zedge:qwen] shim did not become healthy');
    return;
  }

  // Warm the model once so the first user turn is not the cold prefill.
  try {
    await fetch(shimUrl + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(240_000),
      body: JSON.stringify({
        model: MODEL_ID,
        messages: [{ role: 'user', content: 'Hi' }],
        max_tokens: 1,
        disable_thinking: true,
        stream: false,
      }),
    });
  } catch {
    console.warn('[zedge:qwen] warmup request failed');
  }
  // Wait for the warmup generation to leave the station before serving.
  const idleDeadline = Date.now() + 180_000;
  for (;;) {
    try {
      const response = await fetch(stationUrl + '/status', {
        signal: AbortSignal.timeout(2000),
      });
      if (response.ok) {
        const status = (await response.json()) as { inflight?: unknown };
        if (status.inflight === 0 || status.inflight === undefined) break;
      }
    } catch {
      // keep polling
    }
    if (Date.now() >= idleDeadline) {
      console.warn('[zedge:qwen] station still busy after warmup');
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  writeFileSync(
    join(homedir(), '.edgework', 'zedge-qwen-lane.json'),
    JSON.stringify({ stationUrl, shimUrl, model: MODEL_ID, updatedAt: Date.now() }, null, 2)
  );
  process.env.ZEDGE_FAT_STATION_URL = stationUrl;
  process.env.ZEDGE_FORKJOIN_URL = shimUrl;
  process.env.ZEDGE_MOONSHINE_URL = shimUrl;
  process.env.ZEDGE_MOONSHINE_MODEL = MODEL_ID;
  process.env.ZEDGE_INFERENCE_LOG_FILE =
    process.env.ZEDGE_INFERENCE_LOG_FILE ?? '/tmp/zedge-qwen-inference.log';
  process.env.ZEDGE_QWEN_PROVISIONED = '1';
  console.log(
    '[zedge:qwen] provisional lane ready station=' +
      stationUrl +
      ' shim=' +
      shimUrl
  );
}