// Fakes for the scheduling tests (reminders, birthdays, polls): a sendable channel that records the
// full MessageCreateOptions it was given and resolves to a message id like discord.js does, and a
// ready client that fetches those channels. Guild members can be attached for the birthday
// announcer's membership check.
import {
  ChannelType,
  type Client,
  Collection,
  type GuildTextBasedChannel,
  type Message,
  type MessageCreateOptions,
} from 'discord.js';
import { createFakeMessage, sentContent } from './fakeDiscord';
import { createRecorder, type Recorder } from './recorder';

export type FakeGuildMember = { id: string; displayName: string };

export type FakePostableChannel = {
  channel: {
    id: string;
    type: ChannelType;
    isTextBased: () => boolean;
    send: Recorder<[MessageCreateOptions], Promise<{ id: string }>>;
    guild?: { members: { fetch: Recorder<[string], Promise<FakeGuildMember>> } };
  };
  sent: MessageCreateOptions[];
};

let sentCounter = 0;

export function createPostableChannel(
  opts: {
    id?: string;
    sendImpl?: (options: MessageCreateOptions) => Promise<{ id: string }>;
    /** Members of the channel's guild; a fetch for anyone else rejects with Unknown Member (10007). */
    members?: FakeGuildMember[];
  } = {},
): FakePostableChannel {
  const sent: MessageCreateOptions[] = [];
  const send = createRecorder<[MessageCreateOptions], Promise<{ id: string }>>(async (options) => {
    if (opts.sendImpl) {
      const result = await opts.sendImpl(options);
      sent.push(options);
      return result;
    }
    sent.push(options);
    return { id: `sent-${++sentCounter}` };
  });
  const members = opts.members;
  const guild = members
    ? {
        members: {
          fetch: createRecorder<[string], Promise<FakeGuildMember>>(async (userId) => {
            const found = members.find((m) => m.id === userId);
            if (!found) throw Object.assign(new Error('Unknown Member'), { code: 10007, status: 404 });
            return found;
          }),
        },
      }
    : undefined;
  return {
    channel: { id: opts.id ?? 'channel-1', type: ChannelType.GuildText, isTextBased: () => true, send, guild },
    sent,
  };
}

/** A Discord REST error shaped like DiscordAPIError (code + status). */
export function discordError(code: number, message = `Discord error ${code}`): Error {
  return Object.assign(new Error(message), { code, status: code === 10003 ? 404 : 403 });
}

export function createSchedulingClient(
  channels: Record<string, FakePostableChannel['channel'] | GuildTextBasedChannel>,
  opts: { botName?: string } = {},
): { client: Client<true>; channelsFetch: Recorder<[string], Promise<unknown>> } {
  const channelsFetch = createRecorder<[string], Promise<unknown>>(async (id) => {
    const found = channels[id];
    if (!found) throw discordError(10003, 'Unknown Channel');
    return found;
  });
  const built = {
    channels: { fetch: channelsFetch },
    user: { id: 'bot-1', displayName: opts.botName ?? 'Frigidaire' },
    users: {
      fetch: async (id: string) => {
        throw discordError(10013, `Unknown User ${id}`);
      },
    },
  };
  return { client: built as unknown as Client<true>, channelsFetch };
}

export type FakeTaskChannel = {
  channel: GuildTextBasedChannel;
  /** What was posted in it. */
  sent: string[];
};

/**
 * A server text channel a scheduled task's turn can run in: createFakeMessage's channel (history fetches and
 * all) inside a guild with these members. Posting records the text.
 */
export function createTaskChannel(opts: {
  id: string;
  members: FakeGuildMember[];
  history?: Message[];
  sendImpl?: () => Promise<{ id: string }>;
}): FakeTaskChannel {
  const sent: string[] = [];
  const fake = createFakeMessage({
    channelId: opts.id,
    channelMessages: opts.history ?? [],
    sendImpl: async (payload) => {
      const result = opts.sendImpl ? await opts.sendImpl() : { id: `${++sentCounter}` };
      sent.push(sentContent(payload));
      return result;
    },
  });
  const channel = fake.message.channel;
  const members = opts.members.map((m) => ({
    ...m,
    user: { id: m.id, username: m.displayName.toLowerCase(), displayName: m.displayName, bot: false },
  }));
  Object.assign(channel, {
    client: fake.message.client,
    guild: {
      id: 'guild-1',
      members: {
        cache: new Collection(members.map((m) => [m.id, m])),
        fetch: async (id: string) => {
          const found = members.find((m) => m.id === id);
          if (!found) throw discordError(10007, 'Unknown Member');
          return found;
        },
      },
    },
  });
  return { channel: channel as unknown as GuildTextBasedChannel, sent };
}
