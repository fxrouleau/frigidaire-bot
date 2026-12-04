import { describe, expect, it } from 'vitest';
import type { CatalogModel } from './modelCatalog';
import { modelBaseId, modelTokens, resolveModel, searchModels, unusableReason } from './modelResolver';

const DAY = 86_400;

function model(id: string, opts: Partial<Omit<CatalogModel, 'id'>> & { input?: string[]; output?: string[] } = {}) {
  return {
    id,
    name: opts.name ?? id,
    created: opts.created ?? 0,
    inputModalities: new Set(opts.input ?? ['text', 'image']),
    outputModalities: new Set(opts.output ?? ['text']),
    zdr: opts.zdr ?? true,
  } satisfies CatalogModel;
}

// Shaped like OpenRouter's list in December 2026: an undated alias and two dated releases of one model.
const MODELS: CatalogModel[] = [
  model('deepseek/deepseek-v4.1-flash', { name: 'DeepSeek: DeepSeek V4.1 Flash', created: 910 * DAY }),
  model('deepseek/deepseek-v4.1-flash-1017', { name: 'DeepSeek: DeepSeek V4.1 Flash (1017)', created: 1017 * DAY }),
  model('deepseek/deepseek-v4.1-flash-1017:free', { name: 'DeepSeek V4.1 Flash (free)', created: 1018 * DAY, zdr: false }),
  model('deepseek/deepseek-v4-pro', { name: 'DeepSeek: DeepSeek V4 Pro', created: 423 * DAY }),
  model('deepseek/deepseek-v4-pro-0813', { name: 'DeepSeek: DeepSeek V4 Pro (0813)', created: 813 * DAY }),
  model('deepseek/deepseek-v4-flash', { name: 'DeepSeek: DeepSeek V4 Flash', created: 424 * DAY }),
  model('google/gemini-3.5-flash', { name: 'Google: Gemini 3.5 Flash', created: 500 * DAY, input: ['text', 'image', 'video'] }),
  model('google/gemini-3.5-flash-lite', { name: 'Google: Gemini 3.5 Flash Lite', created: 501 * DAY, input: ['text', 'image', 'video'] }),
  model('google/gemini-3.5-flash-image', { name: 'Google: Nano Banana 3', created: 502 * DAY, output: ['image', 'text'] }),
  model('z-ai/glm-5.3', { name: 'Z.ai: GLM 5.3', created: 300 * DAY, input: ['text'] }),
  model('closed/secret-model', { name: 'Closed: Secret Model', created: 900 * DAY, zdr: false }),
];

describe('modelTokens and modelBaseId', () => {
  it('splits ids and names into comparable words', () => {
    expect(modelTokens('deepseek/deepseek-v4.1-flash')).toEqual(['deepseek', 'deepseek', '4.1', 'flash']);
    expect(modelTokens('DeepSeek 4.1')).toEqual(['deepseek', '4.1']);
    expect(modelTokens('qwen3-235b')).toEqual(['qwen', '3', '235', 'b']);
  });

  it('drops a trailing release date and any variant', () => {
    expect(modelBaseId('deepseek/deepseek-v4.1-flash-1017')).toBe('deepseek/deepseek-v4.1-flash');
    expect(modelBaseId('deepseek/deepseek-v4.1-flash-20260910')).toBe('deepseek/deepseek-v4.1-flash');
    expect(modelBaseId('openai/gpt-5-2025-08-07')).toBe('openai/gpt-5');
    expect(modelBaseId('x/model-1017:free')).toBe('x/model');
    expect(modelBaseId('z-ai/glm-5.3')).toBe('z-ai/glm-5.3');
  });
});

describe('resolveModel', () => {
  it('takes the newest dated version when a loose name fits one model', () => {
    const r = resolveModel('DeepSeek 4.1', MODELS);
    expect(r).toMatchObject({ kind: 'match', model: { id: 'deepseek/deepseek-v4.1-flash-1017' }, versions: 2 });
    expect(resolveModel('deepseek v4.1 flash', MODELS)).toMatchObject({
      model: { id: 'deepseek/deepseek-v4.1-flash-1017' },
    });
  });

  it('asks when the name fits different models', () => {
    const r = resolveModel('deepseek 4', MODELS);
    expect(r.kind).toBe('ambiguous');
    if (r.kind !== 'ambiguous') return;
    // The newest version of each, newest first.
    expect(r.candidates.map((m) => m.id)).toEqual(['deepseek/deepseek-v4-pro-0813', 'deepseek/deepseek-v4-flash']);
  });

  it('prefers the closest name over a longer one', () => {
    expect(resolveModel('gemini 3.5 flash', MODELS)).toMatchObject({ kind: 'match', model: { id: 'google/gemini-3.5-flash' } });
    expect(resolveModel('glm 5.3', MODELS)).toMatchObject({ model: { id: 'z-ai/glm-5.3' } });
  });

  it('accepts an exact id, in any case', () => {
    expect(resolveModel('DeepSeek/DeepSeek-V4-Pro', MODELS)).toMatchObject({
      kind: 'exact',
      model: { id: 'deepseek/deepseek-v4-pro' },
    });
  });

  it('never picks a model without a zero-data-retention provider, and says why', () => {
    expect(resolveModel('secret model', MODELS)).toEqual({
      kind: 'none',
      excluded: [{ model: MODELS[10], reason: 'no zero-data-retention provider' }],
    });
    expect(resolveModel('deepseek/deepseek-v4.1-flash-1017:free', MODELS)).toMatchObject({ kind: 'none' });
  });

  it('keeps to models that can do the job', () => {
    expect(resolveModel('glm 5.3', MODELS, { input: ['image'] })).toMatchObject({
      kind: 'none',
      excluded: [{ reason: "can't read images" }],
    });
    expect(resolveModel('gemini 3.5', MODELS, { output: 'image' })).toMatchObject({
      kind: 'match',
      model: { id: 'google/gemini-3.5-flash-image' },
    });
    expect(unusableReason(MODELS[9], { input: ['video'] })).toBe("can't read video");
  });

  it('finds nothing for unknown names', () => {
    expect(resolveModel('llama 9', MODELS)).toEqual({ kind: 'none', excluded: [] });
    expect(resolveModel('  ', MODELS)).toEqual({ kind: 'none', excluded: [] });
  });
});

describe('searchModels', () => {
  it('lists the newest usable models when nothing is typed', () => {
    const ids = searchModels('', MODELS, {}, 3).map((m) => m.id);
    expect(ids).toEqual([
      'deepseek/deepseek-v4.1-flash-1017',
      'deepseek/deepseek-v4.1-flash',
      'deepseek/deepseek-v4-pro-0813',
    ]);
  });

  it('matches a half-typed last word and leaves out unusable models', () => {
    const ids = searchModels('deepseek 4.1 fl', MODELS).map((m) => m.id);
    expect(ids).toEqual(['deepseek/deepseek-v4.1-flash-1017', 'deepseek/deepseek-v4.1-flash']);
    expect(searchModels('secr', MODELS)).toEqual([]);
    expect(searchModels('gem', MODELS, { input: ['video'] }).map((m) => m.id)).toEqual([
      'google/gemini-3.5-flash',
      'google/gemini-3.5-flash-lite',
    ]);
  });

  it('falls back to plain substring matches', () => {
    expect(searchModels('nano ban', MODELS).map((m) => m.id)).toEqual(['google/gemini-3.5-flash-image']);
    expect(searchModels('-lite', MODELS).map((m) => m.id)).toEqual(['google/gemini-3.5-flash-lite']);
  });
});
