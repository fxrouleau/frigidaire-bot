// The chat provider, rebuilt when the chat model or its fallbacks change (a live setting: /model, or asking
// the bot). The agent resolves the provider once per turn and keeps it for the whole turn, so a turn under
// way finishes on the model it started with and the next turn uses the new one. A switch costs the
// provider's prompt cache on OpenRouter's side and its image cache here; nothing else is lost.
import { config } from '../config';
import { logger } from '../logger';
import { OpenRouterProvider } from './providers/openRouterProvider';
import type { AiProvider } from './types';

type Built = { key: string; provider: AiProvider };

let current: Built | undefined;

function modelsKey(): string {
  return [config.models.chat, ...config.models.chatFallbacks].join(',');
}

/** The chat provider for the current CHAT_MODEL and CHAT_FALLBACK_MODELS, constructed on first use. */
export function getProvider(build: () => AiProvider = () => new OpenRouterProvider()): AiProvider {
  const key = modelsKey();
  if (!current || current.key !== key) {
    if (current) logger.info(`chat provider: models changed (${current.key} → ${key}), new turns use them`);
    current = { key, provider: build() };
  }
  return current.provider;
}

/** Tests: forget the built provider. */
export function resetProviderForTesting(): void {
  current = undefined;
}
