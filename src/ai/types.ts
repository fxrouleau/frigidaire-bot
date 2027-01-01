import type { Message } from 'discord.js';

export type NormalizedContentPart = { type: 'text'; text: string } | { type: 'image'; url: string };

export type ConversationEntry =
  | {
      kind: 'message';
      role: 'system' | 'developer' | 'assistant' | 'user';
      content: NormalizedContentPart[];
      name?: string;
      /**
       * Discord ids of the message(s) this entry renders: the source message of a user entry, every chunk
       * of a sent reply, every message quoted in a reply-context entry. Lets a turn tell whether a message
       * is already in the window (e.g. the one being replied to); dropped along with the entry on trim.
       */
      messageIds?: string[];
      /** Ids of the long-term memories rendered into this (developer) entry, for cross-turn dedup. */
      memoryIds?: number[];
      /** Keys (`note:<id>@<version>`) of the notes rendered into this (developer) entry, for cross-turn dedup. */
      noteKeys?: string[];
      /**
       * The member who wrote this user entry (main account id; relays count as their author): who took part
       * in the window, for circle notes (a circle shows when several of its members are in the conversation).
       */
      authorId?: string;
    }
  | {
      kind: 'tool_call';
      id: string;
      name: string;
      arguments: Record<string, unknown>;
    }
  | {
      kind: 'tool_result';
      id: string;
      name: string;
      content: string;
    };

// Bump whenever the ConversationEntry/ConversationState shape changes: persisted rows carrying an
// older version are discarded on restore (the conversation simply starts fresh), so a shape change
// can never feed a stale-shaped blob back into the running orchestrator.
// v2: dropped the multi-provider era fields (providerId, thoughts, thoughtSignature).
// v3: message entries carry their Discord `messageIds` / rendered `memoryIds`; the state carries
// `lastSeenMessageId`.
// v4: entries carry rendered `noteKeys` and user entries their `authorId`; the state carries `injectedNoteKeys`
// (memory v2 notes).
export const CONVERSATION_STATE_SCHEMA_VERSION = 4;

export type ProviderToolType = 'function' | 'web_search';

export type ProviderToolDefinition = {
  name: string;
  type: ProviderToolType;
  description?: string;
  parameters?: Record<string, unknown>;
  /**
   * True when the host (this bot) is responsible for executing the tool and sending the output
   * back to the provider.
   */
  hostHandled?: boolean;
};

export type ProviderToolCall = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
};

export type ProviderChatResponse = {
  text?: string;
  toolCalls: ProviderToolCall[];
  outputEntries: ConversationEntry[];
  raw?: unknown;
  /** The model that actually answered (OpenRouter's `model` field; differs from the request under fallbacks). */
  servedBy?: string;
};

/** A file a tool wants attached to the bot's reply for this turn (a generated image, a sandbox chart, …). */
export type TurnFile = { attachment: Buffer; name: string };

/**
 * Side effects tools produce during one chat turn, applied by the orchestrator when it sends the reply:
 * files ride on the reply itself instead of a separate message, and a turn whose only output is a
 * reaction may end without any text.
 */
export type TurnEffects = {
  files: TurnFile[];
  /** Emojis already added as reactions to the triggering message this turn. */
  reactions: string[];
};

export function createTurnEffects(): TurnEffects {
  return { files: [], reactions: [] };
}

/**
 * A chat turn a scheduled task starts when it comes due (src/scheduling/taskRunner.ts): nobody just wrote
 * anything, and the answer is a post of its own instead of a reply.
 */
export type TaskTurn = {
  id: number;
  /** ScheduledTask.chain: how many runs in a row scheduled the next one themselves. */
  chain: number;
  /** Where the task was asked for. */
  sourceUrl: string | null;
  /** What the model reads in place of a member's message: what is due, and the instructions. */
  prompt: string;
  /** The post for an answer: who it pings, the answer, the line saying where it comes from. */
  render: (answer: string) => string;
};

export type TaskOutcome =
  | { status: 'posted' }
  /** The run decided there was nothing to post. */
  | { status: 'silent' }
  /** `retryable`: it had not run a tool or posted anything yet, so running it again repeats nothing. */
  | { status: 'failed'; error: string; retryable: boolean };

export interface ToolHandlerContext {
  message: Message;
  provider: AiProvider;
  channelId: string;
  turn: TurnEffects;
  /** Set when a scheduled task runs the turn: `message` then stands in for one (src/scheduling/taskMessage.ts). */
  task?: TaskTurn;
}

export type ToolHandler = (ctx: ToolHandlerContext, args: Record<string, unknown>) => Promise<string>;

export type ToolDefinition = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  handler: ToolHandler;
  /**
   * Optional gate evaluated when the provider builds its tool list: a tool whose backing feature is not
   * configured (e.g. run_code without SANDBOX_URL) is simply not offered to the model. Absent ⇒ enabled.
   */
  isEnabled?: () => boolean;
  /**
   * The tool acts on what a member just wrote: it reacts to their message, takes their word for something,
   * or does something only their own say-so allows. Not offered when a scheduled task runs the turn.
   */
  needsMember?: boolean;
};

export type ChatInput = {
  messages: ConversationEntry[];
  tools: ProviderToolDefinition[];
  toolChoice?: 'auto' | 'none';
  /** Cancels the request (a follow-up came in mid-call: src/ai/turnSteering.ts). */
  signal?: AbortSignal;
  /** What the call counts as in the usage ledger (default: chat). */
  feature?: 'chat' | 'scheduled_task';
};

export type ImageGenerationOptions = {
  refinePrevious?: boolean;
  sourceImageUrl?: string;
  /** The current chat turn: the generated image is attached to the bot's reply instead of posted on its own. */
  turn?: TurnEffects;
};

export interface AiProvider {
  id: string;
  defaultModel: string;
  /** Every model a chat request may be served by, primary first (fallback routing). Absent ⇒ [defaultModel]. */
  readonly chatModels?: string[];
  supportedTools: ProviderToolDefinition[];
  chat(input: ChatInput): Promise<ProviderChatResponse>;
  generateImage?(message: Message, prompt: string, options?: ImageGenerationOptions): Promise<string>;
}
