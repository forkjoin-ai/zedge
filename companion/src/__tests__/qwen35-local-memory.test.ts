import { describe, expect, test } from '@a0n/gnosis/test';

import {
  qwen35LocalLaneEligible,
  qwen35LocalLaneRefusalReason,
} from '../qwen35-local-memory.ts';

const GiB = 1024 * 1024 * 1024;

describe('qwen35 local memory gate', () => {
  test('accepts hosts with 12 GiB or more', () => {
    expect(qwen35LocalLaneEligible(12 * GiB)).toBe(true);
    expect(qwen35LocalLaneEligible(32 * GiB)).toBe(true);
    expect(qwen35LocalLaneRefusalReason(12 * GiB)).toBeNull();
  });

  test('refuses hosts below 12 GiB', () => {
    expect(qwen35LocalLaneEligible(8 * GiB)).toBe(false);
    expect(qwen35LocalLaneEligible(Number.NaN)).toBe(false);
    expect(qwen35LocalLaneRefusalReason(8 * GiB)).toContain('12 GiB');
  });
});
