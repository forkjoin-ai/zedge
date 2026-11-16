/**
 * Zedge native app shell — the lean handler the native server hosts.
 *
 * This file is the native-lane entry for the zedge companion API. It runs
 * inside the gnosis-uring app-shell mode (--app-file/--app-export) under the
 * in-process native gnexec bridge, in a warm resident session: no Node process,
 * no node:http server creation, no node:net. It therefore imports NOTHING — the
 * native walker refuses Node-only members that would otherwise end the run, and
 * every import here was measured to be unnecessary for the routes Zed uses.
 *
 * The x-gnosis server remains the reference implementation of the request
 * contract (RequestPayload -> {status, headers, body}); this handler implements
 * the same contract with a fixed cost budget. Measured x-gnosis latency was
 * 7-20 s/request, which is why the serving entry is this lean one.
 *
 * Routes:
 *   GET  /health              - liveness + native runtime marker
 *   GET  /probe/ready         - readiness (static; no blocking probes)
 *   GET  /v1/models           - OpenAI model list (static catalog)
 *   POST /v1/chat/completions - proxy to the local inference shim (SSE buffered)
 *   POST /v1/completions      - proxy to the local inference shim
 *   *                         - 404 JSON
 */

const NATIVE_APP_VERSION = '2.0.0-native';
const DEFAULT_INFERENCE_URL = 'http://127.0.0.1:8080';
const LISTEN_PORT =
  process.env && process.env.ZEDGE_COMPANION_PORT
    ? Number(process.env.ZEDGE_COMPANION_PORT) || 7331
    : 7331;

const MODEL_IDS = [
  // The products this native lane actually serves first, so a static fallback
  // never lists a model the local tier cannot answer.
  'qwen35-4b-uncensored',
  'gnosis-local',
  'rwkv7-mini',
  'qwen3-coder-next',
  'muse-glimmer-30b-3',
  'gnosis-local',
  'tinyllama-1.1b',
  'qwen-coder-7b',
  'gemma4-31b-it',
  'smollm2-360m',
  'deepseek-r1-1.5b',
  'phi-3.5-mini',
  'mamba-2.8b',
  'qwen2.5-7b',
  'mistral-7b',
  'codestral-22b',
  'gemma4-12b-it',
  'llama-3.2-3b',
  'qwen3-4b',
  'qwen3-8b',
  'falcon-mamba-7b',
  'gemma3-4b-it',
  'rwkv7-2.9b',
  'qwen2.5-vl-3b',
];

const BOOT_AT = Date.now();

function inferenceBaseUrl(): string {
  const fromEnv = process.env && process.env.ZEDGE_MOONSHINE_URL;
  return fromEnv && String(fromEnv).length > 0 ? String(fromEnv) : DEFAULT_INFERENCE_URL;
}

/**
 * Read one response header. The native fetch returns headers as a PLAIN OBJECT
 * with lowercase keys (there is no Headers class on that path), while node
 * returns a Headers instance; support both so the proxy does not silently
 * misclassify an SSE response as JSON.
 */
function headerValue(headers: any, name: string): string | null {
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    const value = headers.get(name);
    return value === undefined || value === null ? null : String(value);
  }
  const lower = name.toLowerCase();
  const value = headers[lower] !== undefined ? headers[lower] : headers[name];
  return value === undefined || value === null ? null : String(value);
}

function json(status: number, body: any, headers?: any) {
  const merged: any = { 'content-type': 'application/json' };
  if (headers) {
    const keys = Object.keys(headers);
    for (let i = 0; i < keys.length; i++) {
      merged[keys[i]] = headers[keys[i]];
    }
  }
  return { status: status, headers: merged, body: body };
}

function openAiError(status: number, message: string, type: string) {
  return json(status, { error: { message: message, type: type, code: null, param: null } });
}

function readBodyText(req: any): string {
  const body = req && req.body;
  return body === undefined || body === null ? '' : String(body);
}

function parseJsonBody(text: string): any {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function proxyInference(path: string, method: string, req: any): Promise<any> {
  const url = inferenceBaseUrl() + path;
  const headers: any = { 'content-type': 'application/json' };
  const auth = req && req.headers && req.headers.authorization;
  if (auth) headers.authorization = String(auth);
  const init: any = { method: method, headers: headers };
  if (method === 'POST') init.body = readBodyText(req);
  let response: any;
  try {
    response = await fetch(url, init);
  } catch (error) {
    return openAiError(
      503,
      'native zedge: no inference tier answered at ' + inferenceBaseUrl() +
        ' (start the moonshine shim / fat-station); ' + String(error),
      'inference_unavailable'
    );
  }
  const text = await response.text();
  const contentType = headerValue(response.headers, 'content-type');
  if (contentType && contentType.indexOf('text/event-stream') >= 0) {
    return { status: response.status, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }, body: text };
  }
  const parsed = parseJsonBody(text);
  return json(response.status, parsed === null ? { raw: text } : parsed);
}

export async function handleRequest(req: any): Promise<any> {
  const method = req && req.method ? String(req.method).toUpperCase() : 'GET';
  const path = req && req.path ? String(req.path) : '/';

  if (method === 'GET' && (path === '/health' || path === '/')) {
    return json(200, {
      status: 'ok',
      version: NATIVE_APP_VERSION,
      port: LISTEN_PORT,
      runtime: { hostRuntime: 'gnosis', implementation: 'gnosis-uring+native-gnexec' },
      uptimeMs: Date.now() - BOOT_AT,
      inference: { baseUrl: inferenceBaseUrl() },
    });
  }

  if (method === 'GET' && path === '/probe/ready') {
    // Static and fast: this handler must not block on a health probe. The
    // supervisor's own /health check covers liveness.
    return json(200, {
      status: 'ready',
      ready: true,
      checks: {
        controlPlane: { ready: true },
        nativeRuntime: { ready: true },
      },
    });
  }

  if (method === 'GET' && path === '/v1/models') {
    // Prefer the LIVE tier catalog: it names the loaded default model and the
    // product alias, and it is what Zed's picker should reflect. Fall back to
    // the static list when the tier is down so the picker never empties.
    const authHeader = req && req.headers && req.headers.authorization;
    try {
      const upstream = await fetch(inferenceBaseUrl() + '/v1/models', {
        method: 'GET',
        headers: authHeader ? { authorization: String(authHeader) } : {},
      });
      if (upstream.status === 200) {
        const parsed = parseJsonBody(await upstream.text());
        if (parsed && parsed.object === 'list' && Array.isArray(parsed.data)) {
          return json(200, parsed);
        }
      }
    } catch {
      // Tier down: fall through to the static catalog.
    }
    const data: any[] = [];
    for (let i = 0; i < MODEL_IDS.length; i++) {
      data.push({
        id: MODEL_IDS[i],
        object: 'model',
        owned_by: MODEL_IDS[i] === 'qwen35-4b-uncensored' ? 'gnosis' : i < 2 ? 'gnosis' : 'skymesh',
      });
    }
    return json(200, { object: 'list', data: data });
  }

  if (method === 'POST' && path === '/v1/chat/completions') {
    return proxyInference('/v1/chat/completions', 'POST', req);
  }
  if (method === 'POST' && path === '/v1/completions') {
    return proxyInference('/v1/completions', 'POST', req);
  }
  if (method === 'OPTIONS') {
    return { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }, body: '' };
  }

  return json(404, { error: { message: 'not found: ' + method + ' ' + path, type: 'not_found' } });
}
