import { describe, expect, test } from '@a0n/gnosis/test';

import {
  askKen,
  isKenEnabled,
  isKenModel,
  isKenStrictModel,
  kenAmbientRefs,
  kenAvailability,
  kenConfessionText,
  kenPointedAtMaterial,
  kenQuestionShaped,
  kenSpeakText,
} from '../ken-bridge.ts';

describe('Ken bridge', () => {
  test('recognizes the Ken model ids and no others', () => {
    expect(isKenModel('ken')).toBe(true);
    expect(isKenModel('ken-strict')).toBe(true);
    expect(isKenModel('ken-local')).toBe(true);
    expect(isKenModel('rwkv7-mini')).toBe(false);
    expect(isKenModel('gnosis-local')).toBe(false);
    expect(isKenStrictModel('ken-strict')).toBe(true);
    expect(isKenStrictModel('ken')).toBe(false);
  });

  test('can be disabled without a code change', () => {
    const previous = process.env.ZEDGE_KEN;
    try {
      process.env.ZEDGE_KEN = '0';
      expect(isKenEnabled()).toBe(false);
      delete process.env.ZEDGE_KEN;
      expect(isKenEnabled()).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.ZEDGE_KEN;
      else process.env.ZEDGE_KEN = previous;
    }
  });

  test('answers a single question-shaped turn', () => {
    expect(
      kenQuestionShaped([{ role: 'user', content: 'what is metacognition?' }])
    ).toBe(true);
    expect(
      kenQuestionShaped([{ role: 'user', content: 'where is gate_error_decreases' }])
    ).toBe(true);
  });

  test('does not answer a task or a follow-up', () => {
    expect(
      kenQuestionShaped([{ role: 'user', content: 'implement a retry loop' }])
    ).toBe(false);
    expect(
      kenQuestionShaped([
        { role: 'user', content: 'what is metacognition?' },
        { role: 'assistant', content: 'A gate.' },
        { role: 'user', content: 'and why?' },
      ])
    ).toBe(false);
  });

  test('a turn that points at material may carry code and earlier context', () => {
    // A fenced block is material now: the inline lane can answer from it.
    expect(
      kenQuestionShaped([
        { role: 'user', content: 'what is `cc2`?\n```ts\nconst a = 1;\n```' },
      ])
    ).toBe(true);
    // Earlier turns no longer disqualify a turn; they arrive as refs.
    expect(
      kenQuestionShaped([
        { role: 'system', content: 'workspace: @src/router.ts' },
        { role: 'user', content: 'what is metacognition?' },
        { role: 'assistant', content: 'A gate.' },
        { role: 'user', content: 'where is the router used?' },
      ])
    ).toBe(true);
    // A pointed instruction is a lookup, a plain task still is not.
    expect(kenQuestionShaped([{ role: 'user', content: 'read @src/lib.rs' }])).toBe(true);
    expect(
      kenQuestionShaped([{ role: 'user', content: 'implement @src/lib.rs' }])
    ).toBe(false);
  });

  test('ambient references are collected across the conversation', () => {
    const refs = kenAmbientRefs([
      { role: 'system', content: 'workspace: @src/router.ts and @docs/guide.md' },
      { role: 'user', content: 'what does @src/router.ts:12-20 do?' },
      { role: 'assistant', content: 'It routes. See @src/router.ts again.' },
      { role: 'user', content: 'thanks @alice, mail @team@example.com' },
    ]);
    expect(refs).toEqual(['src/router.ts', 'docs/guide.md', 'src/router.ts:12-20']);
    expect(kenAmbientRefs([{ role: 'user', content: 'thanks @alice' }])).toEqual([]);
    expect(kenPointedAtMaterial('see @src/a.rs')).toBe(true);
    expect(kenPointedAtMaterial('what is metacognition?')).toBe(false);
  });

  test('a confession keeps its horizon', () => {
    const text = kenConfessionText({
      schema: 'ken.reply.v1',
      query: 'what is x?',
      verdict: 'confess',
      reason: 'abstain',
      horizon: 'wiki: no exact topic; nearest: x-ray',
      toll: { chambers: 2, admitted: 0, bules: 2 },
    });
    expect(text).toContain("That's beyond my ken (abstain)");
    expect(text).toContain('Horizon: wiki: no exact topic');
  });

  test('a spoken answer drops trailing newlines only', () => {
    const text = kenSpeakText({
      schema: 'ken.reply.v1',
      query: 'what is 2 plus 2',
      verdict: 'speak',
      source: 'interfere',
      carriers: [],
      text: '4\n',
      toll: { chambers: 3, admitted: 1, bules: 2 },
    });
    expect(text).toBe('4');
  });

  test('reports an unavailable lane instead of throwing', async () => {
    const previous = process.env.KEN_BIN;
    try {
      process.env.KEN_BIN = '/nonexistent/ken-binary';
      const availability = kenAvailability();
      expect(availability.available).toBe(false);
      expect(await askKen('what is 2 plus 2')).toBe(null);
    } finally {
      if (previous === undefined) delete process.env.KEN_BIN;
      else process.env.KEN_BIN = previous;
    }
  });
});
