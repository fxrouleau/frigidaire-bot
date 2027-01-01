import * as crypto from 'node:crypto';
import type { Message } from 'discord.js';
import type OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import sharp from 'sharp';
import { config } from '../../config';
import { logger } from '../../logger';
import { IMAGE_PLACEHOLDER } from '../historyBudget';
import type { SafeFetch } from '../linkReader/safeFetch';
import { downloadMedia, redact } from '../media/download';
import { requireOpenRouterClient } from '../openRouterClient';
import { toolDefinitions } from '../tools';
import type {
  AiProvider,
  ChatInput,
  ConversationEntry,
  ImageGenerationOptions,
  NormalizedContentPart,
  ProviderChatResponse,
  ProviderToolCall,
  ProviderToolDefinition,
} from '../types';
import { featureRequestOptions } from '../usage';

type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail: 'auto' } };

export type OpenRouterProviderOptions = {
  client?: OpenAI;
  model?: string;
  routing?: Record<string, unknown>;
  /** Models OpenRouter tries, in order, when the primary errors. Default: CHAT_FALLBACK_MODELS. */
  fallbackModels?: string[];
  /** The guarded fetch for images on non-Discord hosts (default: the shared createSafeFetch()). */
  safeFetch?: SafeFetch;
  /** Image cache bound in data-URI characters (default IMAGE_CACHE_MAX_BYTES; tests shrink it). */
  imageCacheMaxBytes?: number;
};

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_FETCH_TIMEOUT_MS = 10_000;
const MAX_IMAGE_DIMENSION = 1568;
// A request carries at most this many images, the newest; older ones go out as an [image] marker. A
// window can span hundreds of messages (catch-up, a 500k-token budget), and without a cap every image it
// ever saw would be sent, and downloaded, on every tool round. The cut moves in steps so the request
// prefix (which providers cache) changes once per IMAGE_CAP_STEP new images rather than on every one.
export const MAX_IMAGES_PER_REQUEST = 40;
const IMAGE_CAP_STEP = 10;
// A request's images download a few at a time rather than strictly one after another.
const IMAGE_FETCH_CONCURRENCY = 4;
// Every chat() call re-walks the whole conversation, so without a cache each image in the window would
// be downloaded and decoded again on every tool round of every turn. An LRU (a hit moves to the newest
// end and restarts its TTL), sized well above one request's images so every round of a turn hits, and
// bounded by data-URI size as well as count (a resized PNG can be several MB of base64).
const IMAGE_CACHE_MAX_ENTRIES = 150;
const IMAGE_CACHE_MAX_BYTES = 256 * 1024 * 1024;
const IMAGE_CACHE_TTL_MS = 15 * 60 * 1000;

type CachedImage = { dataUri: Promise<string | undefined>; at: number; bytes: number };

/** A request's images: how many of the oldest go out as a marker, and the data URIs of the rest. */
type ImagePlan = { hidden: number; seen: number; dataUris: Map<string, string | undefined> };

/**
 * How many of a request's `total` images (oldest first) are sent as a marker instead: none up to `max`,
 * then enough to get back under it, in multiples of `step`.
 */
export function imagesToHide(total: number, max = MAX_IMAGES_PER_REQUEST, step = IMAGE_CAP_STEP): number {
  if (total <= max) return 0;
  return Math.min(total, Math.ceil((total - max) / step) * step);
}

export class OpenRouterProvider implements AiProvider {
  public readonly id = 'openrouter';
  public readonly defaultModel: string;
  public readonly supportedTools: ProviderToolDefinition[];

  private readonly client: OpenAI;
  private readonly routing: Record<string, unknown>;
  private readonly fallbackModels: string[];
  private readonly imageCache = new Map<string, CachedImage>();
  private imageCacheBytes = 0;
  private readonly imageCacheMaxBytes: number;
  private readonly safeFetch?: SafeFetch;

  constructor(opts: OpenRouterProviderOptions = {}) {
    this.client = opts.client ?? requireOpenRouterClient('chat');
    this.defaultModel = opts.model ?? config.models.chat;
    this.routing = opts.routing ?? { zdr: true, sort: 'throughput' };
    this.fallbackModels = (opts.fallbackModels ?? config.models.chatFallbacks).filter((m) => m !== this.defaultModel);
    this.safeFetch = opts.safeFetch;
    this.imageCacheMaxBytes = opts.imageCacheMaxBytes ?? IMAGE_CACHE_MAX_BYTES;

    this.supportedTools = toolDefinitions
      .filter((tool) => tool.isEnabled?.() ?? true)
      .map(
        (tool) =>
          ({
            name: tool.name,
            type: 'function',
            description: tool.description,
            parameters: tool.parameters,
            hostHandled: true,
          }) satisfies ProviderToolDefinition,
      );

    // Add native web search — handled by the model itself, not the host
    this.supportedTools.push({
      name: 'web_search',
      type: 'web_search',
      description: 'Search the web for current information.',
      hostHandled: false,
    });
  }

  async chat(input: ChatInput): Promise<ProviderChatResponse> {
    const messages = await this.toOpenAIMessages(input.messages);

    const functionTools: OpenAI.ChatCompletionTool[] = input.tools
      .filter((t) => t.type === 'function')
      .map((t) => ({
        type: 'function' as const,
        function: {
          name: t.name,
          description: t.description ?? '',
          parameters: t.parameters ?? {},
        },
      }));

    const hasWebSearch = input.tools.some((t) => t.type === 'web_search');

    const allTools: unknown[] = [...functionTools];
    if (hasWebSearch) {
      allTools.push({ type: 'openrouter:web_search' });
    }

    const response = await this.client.chat.completions.create(
      {
        model: this.defaultModel,
        // OpenRouter model fallbacks: `models` lists the chain in priority order, primary first; when a
        // model errors (down, rate-limited, context too long, moderation) the next one answers, and the
        // response's `model` names whichever did. Provider preferences (zdr) apply to every hop.
        ...(this.fallbackModels.length > 0 ? { models: [this.defaultModel, ...this.fallbackModels] } : {}),
        messages,
        tools: allTools.length > 0 ? (allTools as OpenAI.ChatCompletionTool[]) : undefined,
        tool_choice: input.toolChoice === 'none' ? 'none' : 'auto',
        // @ts-expect-error OpenRouter-specific field
        provider: this.routing,
      },
      { ...featureRequestOptions(input.feature ?? 'chat'), signal: input.signal },
    );

    return parseOpenRouterResponse(response);
  }

  /** Every model a chat request may be served by: the primary, then the fallbacks in order. */
  get chatModels(): string[] {
    return [this.defaultModel, ...this.fallbackModels];
  }

  async generateImage(message: Message, prompt: string, options?: ImageGenerationOptions): Promise<string> {
    const { generateLocalImage } = await import('../tools/localImageGenerator');
    return generateLocalImage(message, prompt, options);
  }

  private async toOpenAIMessages(entries: ConversationEntry[]): Promise<ChatCompletionMessageParam[]> {
    const images = await this.planImages(entries);
    const messages: ChatCompletionMessageParam[] = [];
    let i = 0;

    while (i < entries.length) {
      const entry = entries[i];

      // Merge consecutive tool_call entries (and an optional trailing assistant message) into one
      if (entry.kind === 'tool_call') {
        const toolCalls: { id: string; type: 'function'; function: { name: string; arguments: string } }[] = [];

        while (i < entries.length) {
          const candidate = entries[i];
          if (candidate.kind !== 'tool_call') break;
          toolCalls.push({
            id: candidate.id,
            type: 'function',
            function: { name: candidate.name, arguments: JSON.stringify(candidate.arguments) },
          });
          i++;
        }

        // Check if the next entry is an assistant message to merge as content
        let content: string | null = null;
        const next = entries[i];
        if (next && next.kind === 'message' && next.role === 'assistant') {
          content = next.content.map((p) => (p.type === 'text' ? p.text : `[image]: ${p.url}`)).join('\n');
          i++;
        }

        messages.push({
          role: 'assistant',
          content,
          tool_calls: toolCalls,
        });
        continue;
      }

      messages.push(this.toOpenAIMessage(entry, images));
      i++;
    }

    return messages;
  }

  /**
   * Picks the images a request sends (the newest MAX_IMAGES_PER_REQUEST, see imagesToHide) and resolves
   * them to data URIs, IMAGE_FETCH_CONCURRENCY at a time. Only user messages carry images to the model.
   */
  private async planImages(entries: ConversationEntry[]): Promise<ImagePlan> {
    const urls: string[] = [];
    for (const entry of entries) {
      if (entry.kind !== 'message' || entry.role !== 'user') continue;
      for (const part of entry.content) if (part.type === 'image') urls.push(part.url);
    }
    const hidden = imagesToHide(urls.length);
    const pending = [...new Set(urls.slice(hidden))];
    const dataUris = new Map<string, string | undefined>();
    const worker = async () => {
      for (let url = pending.shift(); url !== undefined; url = pending.shift()) {
        dataUris.set(url, await this.imageAsDataUri(url));
      }
    };
    await Promise.all(Array.from({ length: Math.min(IMAGE_FETCH_CONCURRENCY, pending.length) }, worker));
    return { hidden, seen: 0, dataUris };
  }

  private toOpenAIMessage(
    entry: Exclude<ConversationEntry, { kind: 'tool_call' }>,
    images: ImagePlan,
  ): ChatCompletionMessageParam {
    if (entry.kind === 'tool_result') {
      return {
        role: 'tool',
        tool_call_id: entry.id,
        content: entry.content,
      };
    }

    if (entry.role === 'assistant') {
      const text = entry.content.map((p) => (p.type === 'text' ? p.text : `[image]: ${p.url}`)).join('\n');
      return { role: 'assistant', content: text };
    }

    if (entry.role === 'developer' || entry.role === 'system') {
      const text = entry.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n');
      return { role: 'system', content: text };
    }

    // user message
    const parts = this.buildContentParts(entry.content, images);
    if (parts.length === 1 && parts[0].type === 'text') {
      return { role: 'user', content: parts[0].text };
    }
    return { role: 'user', content: parts };
  }

  private buildContentParts(content: NormalizedContentPart[], images: ImagePlan): ChatContentPart[] {
    if (content.length === 0) return [{ type: 'text', text: '' }];
    const parts: ChatContentPart[] = [];
    for (const part of content) {
      if (part.type === 'image') {
        if (images.seen++ < images.hidden) {
          parts.push({ type: 'text', text: IMAGE_PLACEHOLDER });
          continue;
        }
        const dataUri = images.dataUris.get(part.url);
        if (dataUri) {
          parts.push({ type: 'image_url', image_url: { url: dataUri, detail: 'auto' } });
        }
      } else {
        parts.push({ type: 'text', text: part.text });
      }
    }
    return parts.length > 0 ? parts : [{ type: 'text', text: '' }];
  }

  /**
   * Memoized fetch + resize of an image URL (LRU, TTL'd, bounded by count and size); a failed fetch is
   * cached too so it is not retried every round. Never rejects.
   */
  private imageAsDataUri(url: string): Promise<string | undefined> {
    if (url.startsWith('data:')) return Promise.resolve(url);

    const now = Date.now();
    const cached = this.imageCache.get(url);
    if (cached) {
      this.imageCache.delete(url);
      if (now - cached.at < IMAGE_CACHE_TTL_MS) {
        cached.at = now;
        this.imageCache.set(url, cached);
        return cached.dataUri;
      }
      this.imageCacheBytes -= cached.bytes;
    }

    const entry: CachedImage = { dataUri: this.fetchImageAsBase64(url), at: now, bytes: 0 };
    this.imageCache.set(url, entry);
    void entry.dataUri.then((dataUri) => {
      // Evicted (or replaced) while downloading: nothing of it is held any more.
      if (!dataUri || this.imageCache.get(url) !== entry) return;
      entry.bytes = dataUri.length;
      this.imageCacheBytes += entry.bytes;
      this.evictImages();
    });
    this.evictImages();
    return entry.dataUri;
  }

  /** Drops the least recently used images until the cache is within bounds; the newest always stays. */
  private evictImages(): void {
    for (const [url, entry] of this.imageCache) {
      const over = this.imageCache.size > IMAGE_CACHE_MAX_ENTRIES || this.imageCacheBytes > this.imageCacheMaxBytes;
      if (!over || this.imageCache.size <= 1) break;
      this.imageCache.delete(url);
      this.imageCacheBytes -= entry.bytes;
    }
  }

  private async fetchImageAsBase64(url: string): Promise<string | undefined> {
    try {
      // Discord's CDN and media proxy are fetched directly; any other host (a link preview's og:image)
      // goes through the SSRF-guarded fetch, which also refuses anything that isn't an image.
      const download = await downloadMedia(url, {
        maxBytes: MAX_IMAGE_BYTES,
        timeoutMs: IMAGE_FETCH_TIMEOUT_MS,
        accept: ['image/*'],
        safeFetch: this.safeFetch,
      });
      if (!download.ok) {
        logger.warn(`Failed to fetch image (${download.reason}): ${redact(url)}`);
        return undefined;
      }
      // SVG is markup the image pipeline would rasterize: not something to render on a stranger's behalf.
      const declaredType = (download.contentType ?? '').split(';')[0].trim().toLowerCase();
      if (declaredType === 'image/svg+xml') {
        logger.warn(`Skipping an SVG image: ${redact(url)}`);
        return undefined;
      }

      let buffer: Buffer = download.data;
      let resized = false;
      try {
        const image = sharp(buffer);
        const metadata = await image.metadata();
        const width = metadata.width ?? 0;
        const height = metadata.height ?? 0;

        if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
          logger.info(`Resizing image from ${width}x${height} (max ${MAX_IMAGE_DIMENSION}px): ${url}`);
          buffer = await image
            .resize({ width: MAX_IMAGE_DIMENSION, height: MAX_IMAGE_DIMENSION, fit: 'inside' })
            .png()
            .toBuffer();
          resized = true;
        }
      } catch (resizeError) {
        logger.warn(`Failed to resize image, using original: ${url}`, resizeError);
      }

      const mimeType = resized ? 'image/png' : declaredType || 'image/png';
      return `data:${mimeType};base64,${buffer.toString('base64')}`;
    } catch (error) {
      logger.warn(`Failed to download image for base64 conversion: ${url}`, error);
      return undefined;
    }
  }
}

export function extractToolCalls(message: OpenAI.ChatCompletionMessage | undefined): ProviderToolCall[] {
  if (!message?.tool_calls) return [];

  return message.tool_calls
    .filter((call): call is OpenAI.ChatCompletionMessageToolCall & { type: 'function' } => call.type === 'function')
    .map((call) => {
      let args: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(call.function.arguments);
        if (parsed && typeof parsed === 'object') {
          args = parsed as Record<string, unknown>;
        }
      } catch {
        logger.warn(`Failed to parse tool arguments for ${call.function.name}`);
      }

      return {
        id: call.id || crypto.randomUUID(),
        name: call.function.name,
        arguments: args,
      };
    });
}

export function parseOpenRouterResponse(response: OpenAI.ChatCompletion): ProviderChatResponse {
  const choices = response?.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    const maybeError = (response as unknown as { error?: unknown })?.error;
    const snapshot = JSON.stringify(response ?? null).slice(0, 2000);
    logger.error('OpenRouter returned response with no choices', { error: maybeError, snapshot });
    const error: Error & { rawResponse?: unknown } = new Error(
      `OpenRouter returned no choices${maybeError ? `: ${JSON.stringify(maybeError)}` : ''}`,
    );
    error.rawResponse = response;
    throw error;
  }
  const choice = choices[0];
  const msg = choice?.message;
  const text = msg?.content?.trim() || undefined;
  const toolCalls = extractToolCalls(msg);
  const outputEntries: ConversationEntry[] = [];

  for (const call of toolCalls) {
    outputEntries.push({
      kind: 'tool_call',
      id: call.id,
      name: call.name,
      arguments: call.arguments,
    });
  }

  if (text) {
    outputEntries.push({
      kind: 'message',
      role: 'assistant',
      content: [{ type: 'text', text }],
    });
  }

  const servedBy = typeof response.model === 'string' && response.model.length > 0 ? response.model : undefined;
  return { text, toolCalls, outputEntries, raw: response, servedBy };
}
