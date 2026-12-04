import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearConfigOverrides, setConfigOverride } from '../config';
import { logger } from '../logger';
import { FakeProvider } from '../test-support/fakeProvider';
import { getProvider, resetProviderForTesting } from './providerRegistry';
import { OpenRouterProvider } from './providers/openRouterProvider';
import type { AiProvider } from './types';

beforeEach(() => {
  resetProviderForTesting();
  vi.stubEnv('CHAT_MODEL', 'env/chat');
  vi.stubEnv('CHAT_FALLBACK_MODELS', '');
  vi.spyOn(logger, 'info').mockImplementation(() => {});
});

afterEach(() => {
  clearConfigOverrides();
  resetProviderForTesting();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('getProvider', () => {
  it('keeps one provider while the chat models stay the same', () => {
    const build = vi.fn((): AiProvider => new FakeProvider([]));
    const first = getProvider(build);
    expect(getProvider(build)).toBe(first);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it('builds a new one when the chat model or a fallback changes live, leaving the old one intact', () => {
    const build = vi.fn((): AiProvider => new FakeProvider([]));
    const before = getProvider(build);

    setConfigOverride('CHAT_MODEL', 'new/chat');
    const after = getProvider(build);
    expect(after).not.toBe(before);

    setConfigOverride('CHAT_FALLBACK_MODELS', 'backup/model');
    expect(getProvider(build)).not.toBe(after);
    expect(build).toHaveBeenCalledTimes(3);
  });

  it('builds the OpenRouter provider on the current models (a turn holding the old one keeps them)', () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-test');
    const old = getProvider();
    expect(old).toBeInstanceOf(OpenRouterProvider);
    expect(old.defaultModel).toBe('env/chat');

    setConfigOverride('CHAT_MODEL', 'new/chat');
    setConfigOverride('CHAT_FALLBACK_MODELS', 'backup/model');
    const next = getProvider();
    expect(next.defaultModel).toBe('new/chat');
    expect(next.chatModels).toEqual(['new/chat', 'backup/model']);
    expect(old.chatModels).toEqual(['env/chat']);
  });
});
