import { afterEach, describe, expect, test } from '@a0n/gnosis/test';

import { disposeKenResident } from '../ken-bridge.ts';
import { infer } from '../inference-bridge.ts';

const searchTool = {
  type: 'function',
  function: {
    name: 'search_code',
    description: 'Search source code for a literal phrase',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
  },
};

describe('Ken inference tier', () => {
  afterEach(() => {
    disposeKenResident();
  });

  test('answers a corpus question before any model runs', async () => {
    const result = await infer({
      model: 'ken',
      stream: false,
      messages: [{ role: 'user', content: 'what is 2 plus 2?' }],
    });
    expect(result.tier).toBe('ken');
    const body = (await result.response.json()) as {
      choices: Array<{ message: { content: string }; finish_reason: string }>;
    };
    expect(body.choices[0]?.message.content.trim()).toBe('4');
    expect(body.choices[0]?.finish_reason).toBe('stop');
  });

  test('strict Ken answers a miss with a confession that names the horizon', async () => {
    const result = await infer({
      model: 'ken-strict',
      stream: false,
      messages: [{ role: 'user', content: 'what is metacognition?' }],
    });
    expect(result.tier).toBe('ken');
    const body = (await result.response.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    const content = body.choices[0]?.message.content ?? '';
    expect(content).toContain("That's beyond my ken");
    expect(content).toContain('Horizon:');
  });

  test('emits an OpenAI tool call for a declared read-only capability', async () => {
    const result = await infer({
      model: 'ken',
      stream: false,
      messages: [{ role: 'user', content: 'where is gate_error_decreases?' }],
      tools: [searchTool],
    });
    expect(result.tier).toBe('ken');
    const body = (await result.response.json()) as {
      choices: Array<{
        message: {
          content: string | null;
          tool_calls?: Array<{
            type: string;
            function: { name: string; arguments: string };
          }>;
        };
        finish_reason: string;
      }>;
    };
    const choice = body.choices[0];
    expect(choice?.finish_reason).toBe('tool_calls');
    expect(choice?.message.content).toBe(null);
    const call = choice?.message.tool_calls?.[0];
    expect(call?.type).toBe('function');
    expect(call?.function.name).toBe('search_code');
    expect(JSON.parse(call?.function.arguments ?? '{}')).toEqual({
      query: 'gate_error_decreases',
    });
  });

  test('streams a Ken answer as OpenAI SSE', async () => {
    const result = await infer({
      model: 'ken',
      stream: true,
      messages: [{ role: 'user', content: 'what is 2 plus 2?' }],
    });
    expect(result.tier).toBe('ken');
    expect(result.response.headers.get('content-type')).toContain(
      'text/event-stream'
    );
    const text = await result.response.text();
    expect(text).toContain('data: ');
    expect(text).toContain('data: [DONE]');
    expect(text).toContain('4');
  });
});
