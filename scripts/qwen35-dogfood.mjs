#!/usr/bin/env node
import { writeFileSync } from 'node:fs';

const base = process.env.ZEDGE_BASE_URL ?? 'http://127.0.0.1:7331';
const model = process.env.ZEDGE_MODEL ?? 'qwen35-4b-uncensored';
const out = process.env.ZEDGE_DOGFOOD_OUT ?? '/tmp/qwen35-dogfood.json';

async function json(path, body) {
  const started = Date.now();
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(300_000),
  });
  const text = await response.text();
  return { status: response.status, ms: Date.now() - started, text };
}

function isEcho(text) {
  return text.includes('echo fallback');
}

const results = { base, model, startedAt: new Date().toISOString(), checks: [] };
const push = (name, ok, detail) => results.checks.push({ name, ok, ...detail });

const health = await fetch(base + '/health', { signal: AbortSignal.timeout(5000) });
push('health', health.ok, { status: health.status });

const chat = await json('/v1/chat/completions', {
  model,
  messages: [{ role: 'user', content: 'Say hello in one short sentence.' }],
  max_tokens: 32,
  disable_thinking: true,
  stream: false,
});
let chatBody = null;
try { chatBody = JSON.parse(chat.text); } catch {}
const chatContent = chatBody?.choices?.[0]?.message?.content ?? '';
push('chat', chat.status === 200 && chatContent.length > 0 && !isEcho(chat.text), {
  ms: chat.ms,
  content: chatContent.slice(0, 120),
  echo: isEcho(chat.text),
});

if (process.env.ZEDGE_DOGFOOD_FAST === '1') {
  results.ok = results.checks.every((check) => check.ok);
  results.finishedAt = new Date().toISOString();
  writeFileSync(out, JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
  process.exit(results.ok ? 0 : 1);
}

const tool = await json('/v1/chat/completions', {
  model,
  messages: [{ role: 'user', content: 'Call the ping tool.' }],
  tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object', properties: {} } } }],
  auto_tools: false,
  execute_tools: false,
  max_tokens: 48,
  disable_thinking: true,
  stream: false,
});
let toolBody = null;
try { toolBody = JSON.parse(tool.text); } catch {}
const toolCalls = toolBody?.choices?.[0]?.message?.tool_calls ?? [];
push('toolCall', tool.status === 200 && toolCalls.length > 0 && !isEcho(tool.text), {
  ms: tool.ms,
  toolCalls: toolCalls.map((c) => ({ name: c.function?.name, arguments: c.function?.arguments })),
});

const streamStarted = Date.now();
const streamResponse = await fetch(base + '/v1/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model,
    messages: [{ role: 'user', content: 'Count one to three.' }],
    max_tokens: 16,
    disable_thinking: true,
    stream: true,
  }),
  signal: AbortSignal.timeout(300_000),
});
const streamText = await streamResponse.text();
const frames = (streamText.match(/^data: /gm) ?? []).length;
const firstTokenMs = Date.now() - streamStarted;
push('stream', streamResponse.status === 200 && frames > 5 && !isEcho(streamText), {
  ms: firstTokenMs,
  dataFrames: frames,
});

const think = await json('/v1/chat/completions', {
  model,
  messages: [{ role: 'user', content: 'Say hello.' }],
  max_tokens: 96,
  think_budget: 24,
  stream: false,
});
let thinkBody = null;
try { thinkBody = JSON.parse(think.text); } catch {}
const thinkContent = thinkBody?.choices?.[0]?.message?.content ?? '';
push('thinkBudget', think.status === 200 && thinkContent.length > 0 && !isEcho(think.text), {
  ms: think.ms,
  content: thinkContent.slice(0, 120),
});

results.ok = results.checks.every((check) => check.ok);
results.finishedAt = new Date().toISOString();
await (await import('node:fs/promises')).writeFile(out, JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));
process.exit(results.ok ? 0 : 1);