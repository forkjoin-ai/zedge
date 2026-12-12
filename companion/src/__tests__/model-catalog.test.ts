import { describe, expect, test } from '@a0n/gnosis/test';
import {
  DEFAULT_ZEDGE_PREFERRED_MODEL_ID,
  KEN_MODEL_ID,
  LFM3_VL_MODEL_ID,
  MINICPM5_MODEL_ID,
  KEN_STRICT_MODEL_ID,
  buildZedAvailableModels,
  getKnownZedgeModel,
  getKnownZedgeModels,
  isCandidateZedgeModel,
  isFallbackSelectableModel,
  isExactSkymeshModel,
  isForkjoinTierModel,
  normalizeZedgeModelId,
} from '../model-catalog.ts';

describe('Zedge model catalog', () => {
  test('MiniCPM5 is a selectable forkjoin-tier model with per-model routing', () => {
    const model = getKnownZedgeModel(MINICPM5_MODEL_ID);
    expect(model).toBeDefined();
    expect(model?.forkjoinTier).toBe(true);
    // Selectable: the station lane is verified and routing is per model.
    expect(model?.availability).toBeUndefined();
    expect(model?.unavailableReason).toBeUndefined();
    expect(isForkjoinTierModel(MINICPM5_MODEL_ID)).toBe(true);
    // Visible without an allowlist.
    expect(getKnownZedgeModels().map((m) => m.id)).toContain(MINICPM5_MODEL_ID);
  });

  test('LFM3-VL is selectable, served by its own station, and measured', async () => {
    const model = getKnownZedgeModel(LFM3_VL_MODEL_ID);
    expect(model).toBeDefined();
    expect(model?.forkjoinTier).toBe(true);
    expect(model?.availability).toBeUndefined();
    const { forkjoinBaseUrlForModel } = await import('../inference-bridge.ts');
    expect(forkjoinBaseUrlForModel(LFM3_VL_MODEL_ID)).toBe('https://lfm3-vl-2b.forkjoin.ai');
  });

  test('MiniCPM5 forks to its own station, not the default shim', async () => {
    const { forkjoinBaseUrlForModel } = await import('../inference-bridge.ts');
    expect(forkjoinBaseUrlForModel(MINICPM5_MODEL_ID)).toBe(
      'https://minicpm5.forkjoin.ai'
    );
    // An unknown model keeps the operator's default.
    expect(forkjoinBaseUrlForModel('gnosis-local')).not.toBe(
      'https://minicpm5.forkjoin.ai'
    );
  });

  test('marks RWKV-7 Mini text-only so Zed terminates plain responses', () => {
    const model = buildZedAvailableModels(['rwkv7-mini'])[0];
    expect(model?.capabilities).toEqual({
      tools: false,
      images: false,
      parallel_tool_calls: false,
      prompt_cache_key: false,
      chat_completions: true,
      interleaved_reasoning: false,
      max_tokens_parameter: true,
    });
  });

  test('gnosis-local metadata reflects the Moonshine container fallback', () => {
    const model = getKnownZedgeModel('gnosis-local');
    expect(model).toBeDefined();
    expect(model?.displayName).toBe('Gnosis Local (Moonshine)');
    expect(model?.maxTokens).toBe(4096);
  });

  test('includes the docker-compose TinyLlama model metadata', () => {
    const model = getKnownZedgeModel('tinyllama-1.1b');
    expect(model).toBeDefined();
    expect(model?.displayName).toBe('TinyLlama 1.1B (Moonshine)');
    expect(model?.maxTokens).toBe(2048);
  });

  test('exposes the admitted exact Skymesh agentic lanes', () => {
    for (const [id, ownedBy, maxTokens] of [
      ['rwkv7-mini', 'skymesh', 2048],
      ['qwen3-coder-next', 'skymesh', 4096],
      ['muse-glimmer-30b-3', 'skymesh', 256],
    ] as const) {
      const model = getKnownZedgeModel(id);
      expect(model?.ownedBy).toBe(ownedBy);
      expect(model?.maxTokens).toBe(maxTokens);
      expect(model?.forkjoinTier).toBe(true);
      expect(isExactSkymeshModel(id)).toBe(true);
      expect(isFallbackSelectableModel(id)).toBe(true);
      expect(getKnownZedgeModels().some((entry) => entry.id === id)).toBe(true);
    }
  });

  test('includes Qwen2.5 model metadata for the Moonshine KNOT trial', () => {
    const model = getKnownZedgeModel('qwen2.5-0.5b-instruct');
    expect(model).toBeDefined();
    expect(model?.displayName).toBe('Qwen2.5 0.5B Instruct (Moonshine)');
    expect(model?.maxTokens).toBe(2048);
  });

  test('keeps admitted dense Qwen35 hidden and native-tools-off until live agentic verification', () => {
    expect(normalizeZedgeModelId('qwen38')).toBe('qwen-uncensored-27b');
    const model = getKnownZedgeModel('qwen38');
    expect(model).toMatchObject({
      id: 'qwen-uncensored-27b',
      maxTokens: 8192,
      ownedBy: 'gnosis',
      availability: 'candidate',
      forkjoinTier: true,
    });
    expect(model?.unavailableReason).toContain('Exact 27B Paris qspec');
    expect(isCandidateZedgeModel('qwen38')).toBe(true);
    expect(isFallbackSelectableModel('qwen38')).toBe(false);
    expect(isForkjoinTierModel('qwen38')).toBe(true);
    expect(
      getKnownZedgeModels().some((entry) => entry.id === 'qwen-uncensored-27b')
    ).toBe(false);

    // A live Moonshine model list may expose the candidate, but never by
    // silently enabling Zed's native tool protocol.
    expect(buildZedAvailableModels(['qwen38'])[0]?.capabilities).toEqual({
      tools: false,
      images: false,
      parallel_tool_calls: false,
      prompt_cache_key: false,
      chat_completions: true,
      interleaved_reasoning: false,
      max_tokens_parameter: true,
    });
  });

  test('includes Gemma4 RKNOT metadata for the Moonshine hotpath', () => {
    const model = getKnownZedgeModel('gemma4-31b-it');
    expect(model).toBeDefined();
    expect(model?.displayName).toBe('Gemma4 31B Instruct (Moonshine RKNOT)');
    expect(model?.maxTokens).toBe(8192);
  });

  test('tracks Codestral 22B as a mesh model gated by live runtime sync', () => {
    expect(normalizeZedgeModelId('codestral')).toBe('codestral-22b');
    const model = getKnownZedgeModel('codestral');
    expect(model).toBeDefined();
    expect(model?.id).toBe('codestral-22b');
    expect(model?.displayName).toBe('Codestral 22B (CPU middle race)');
    expect(model?.maxTokens).toBe(8192);
    expect(model?.availability).toBeUndefined();
    expect(model?.unavailableReason).toBeUndefined();
    expect(isCandidateZedgeModel('codestral')).toBe(false);
    expect(isFallbackSelectableModel('codestral')).toBe(true);
    expect(isForkjoinTierModel('codestral')).toBe(true);
    expect(getKnownZedgeModels().some((entry) => entry.id === model?.id)).toBe(
      true
    );
  });

  test('keeps the Loki adult research model explicit and forkjoin-routed', () => {
    const previousModels = process.env.ZEDGE_MODELS;
    const previousAllModels = process.env.ZEDGE_ALL_MODELS;

    try {
      delete process.env.ZEDGE_MODELS;
      delete process.env.ZEDGE_ALL_MODELS;

      const model = getKnownZedgeModel('loki-erotica-8b');
      expect(model).toBeDefined();
      expect(model?.sensitiveContent).toBe('adult');
      expect(model?.maxTokens).toBe(128);
      expect(isForkjoinTierModel('loki-erotica-8b')).toBe(true);
      expect(
        getKnownZedgeModels().some((entry) => entry.id === model?.id)
      ).toBe(false);

      process.env.ZEDGE_MODELS = 'loki-erotica-8b';
      expect(getKnownZedgeModels().map((entry) => entry.id)).toEqual([
        'loki-erotica-8b',
      ]);
    } finally {
      if (previousModels === undefined) {
        delete process.env.ZEDGE_MODELS;
      } else {
        process.env.ZEDGE_MODELS = previousModels;
      }
      if (previousAllModels === undefined) {
        delete process.env.ZEDGE_ALL_MODELS;
      } else {
        process.env.ZEDGE_ALL_MODELS = previousAllModels;
      }
    }
  });

  test('buildZedAvailableModels does not reintroduce the retired wasm model', () => {
    const models = buildZedAvailableModels(['gnosis-local'], {
      includeLocalWasm: true,
    });

    expect(models.map((model) => model.name)).toEqual(['gnosis-local']);
  });

  test('buildZedAvailableModels canonicalizes Codestral aliases', () => {
    const models = buildZedAvailableModels(['codestral', 'codestral-22b']);

    expect(models.map((model) => model.name)).toEqual(['codestral-22b']);
  });

  test('Ken is the shipped default and is a local catalog model', () => {
    expect(DEFAULT_ZEDGE_PREFERRED_MODEL_ID).toBe(KEN_MODEL_ID);
    const ken = getKnownZedgeModel(KEN_MODEL_ID);
    expect(ken?.displayName).toContain('Ken');
    expect(ken?.maxTokens).toBe(32768);
    // Ken is local and offline; it must never be routed to the mesh lane.
    expect(isForkjoinTierModel(KEN_MODEL_ID)).toBe(false);
    expect(isExactSkymeshModel(KEN_MODEL_ID)).toBe(false);
    expect(isFallbackSelectableModel(KEN_MODEL_ID)).toBe(true);
    expect(getKnownZedgeModels().some((entry) => entry.id === KEN_MODEL_ID)).toBe(
      true
    );
  });

  test('Ken advertises tool calling and strict Ken stays selectable', () => {
    const models = buildZedAvailableModels([KEN_MODEL_ID, KEN_STRICT_MODEL_ID]);
    expect(models.map((model) => model.name)).toEqual([
      KEN_MODEL_ID,
      KEN_STRICT_MODEL_ID,
    ]);
    for (const model of models) {
      expect(model.capabilities?.tools).toBe(true);
      expect(model.capabilities?.chat_completions).toBe(true);
    }
  });
});
