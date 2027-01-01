// The message a scheduled task's turn runs on. Chat turns and their tools are built around the message that
// started them (its channel and history, whose permissions a search uses, who "me" is, where the answer
// goes), and a task that comes due has none. This stands in for it: written by the member the task is for, in
// the task's channel, at this moment. Its id is a snowflake for now, so "what was said before this message"
// means what it should, and reply() posts in the channel, since there is nothing to reply to.
import {
  Collection,
  type GuildMember,
  type GuildTextBasedChannel,
  type Message,
  MessageFlagsBitField,
  type MessageReplyOptions,
  MessageType,
  SnowflakeUtil,
} from 'discord.js';

export type TaskMessageInput = {
  channel: GuildTextBasedChannel;
  /** Whom the task runs for. */
  member: GuildMember;
  content: string;
  now: number;
};

export function createTaskMessage({ channel, member, content, now }: TaskMessageInput): Message<true> {
  const id = SnowflakeUtil.generate({ timestamp: now }).toString();
  const createdAt = new Date(now);
  const standIn = {
    id,
    type: MessageType.Default,
    client: channel.client,
    channel,
    channelId: channel.id,
    guild: channel.guild,
    guildId: channel.guild.id,
    url: `https://discord.com/channels/${channel.guild.id}/${channel.id}/${id}`,
    author: member.user,
    member,
    content,
    cleanContent: content,
    createdAt,
    createdTimestamp: now,
    editedAt: null,
    editedTimestamp: null,
    system: false,
    partial: false,
    webhookId: null,
    applicationId: null,
    flags: new MessageFlagsBitField().freeze(),
    attachments: new Collection(),
    stickers: new Collection(),
    embeds: [],
    components: [],
    mentions: {
      users: new Collection(),
      members: new Collection(),
      roles: new Collection(),
      channels: new Collection(),
      everyone: false,
      repliedUser: null,
    },
    reference: null,
    poll: null,
    thread: null,
    inGuild: () => true,
    reply: (options: string | MessageReplyOptions) => channel.send(options),
  } satisfies Partial<Record<keyof Message, unknown>>;
  return standIn as unknown as Message<true>;
}
