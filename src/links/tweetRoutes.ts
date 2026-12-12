// Tweet routing (RAMBLE_TWEET_HANDLES): when a ramble-redirect member (RAMBLE_USER_IDS, side accounts
// included) posts a link to a tweet by one of the configured handles, the link-fix repost goes to their
// channel (RAMBLE_CHANNEL_ID) instead of the one it was posted in
// (the original is still deleted, exactly as for an in-place repost). Matching looks at the tweet's
// author handle in the URL, so it works for twitter.com / x.com links and for links that already point
// at an embed fixer (fxtwitter, fixupx, …), which are moved without being rewritten.
import type { Channel, Message } from 'discord.js';
import { PermissionFlagsBits } from 'discord.js';
import { config } from '../config';
import { isSamePerson } from '../linkedAccounts';
import { logger } from '../logger';
import { type WebhookTarget, webhookTargetOf } from '../utils';

// Hosts that serve tweets under `/<handle>/status/<id>`: the platform itself, the configured fixers, and
// the fixers people commonly paste by hand.
/** Where a matching tweet goes. */
export type TweetRoute = { handle: string; channelId: string };

const KNOWN_TWEET_HOSTS = [
  'twitter.com',
  'x.com',
  'fxtwitter.com',
  'fixupx.com',
  'vxtwitter.com',
  'fixvx.com',
  'twittpr.com',
  'nitter.net',
  'xcancel.com',
];

const TWEET_URL = /https?:\/\/([a-z0-9.-]+)\/(\w{1,15})\/status\/\d+/gi;

function isTweetHost(host: string): boolean {
  const hosts = [...KNOWN_TWEET_HOSTS, ...config.links.twitterFixers].map((h) => h.toLowerCase());
  const lower = host.toLowerCase();
  return hosts.some((known) => lower === known || lower.endsWith(`.${known}`));
}

/** The author handles (lowercased, in order, deduplicated) of every tweet linked in the text. */
export function tweetAuthors(text: string): string[] {
  const handles: string[] = [];
  for (const match of text.matchAll(TWEET_URL)) {
    if (!isTweetHost(match[1])) continue;
    const handle = match[2].toLowerCase();
    if (!handles.includes(handle)) handles.push(handle);
  }
  return handles;
}

/** The route for this message when its author is a ramble member and it links a listed handle's tweet. */
export function matchTweetRoute(message: Pick<Message, 'content' | 'author'>): TweetRoute | undefined {
  const { tweetHandles, userIds, channelId } = config.ramble;
  if (tweetHandles.length === 0 || userIds.length === 0 || !channelId) return undefined;
  if (!userIds.some((id) => isSamePerson(id, message.author.id))) return undefined;
  const handle = tweetAuthors(message.content).find((h) => tweetHandles.includes(h));
  return handle ? { handle, channelId } : undefined;
}

/**
 * Where a routed repost goes: the rule's channel as a webhook target, or undefined (with a log line) when
 * it can't take one — unknown channel, another server, a DM or locked thread, or the bot lacks Manage
 * Webhooks there. Undefined also when the message is already in that channel: nothing to move.
 */
export async function resolveRouteTarget(message: Message, route: TweetRoute): Promise<WebhookTarget | undefined> {
  if (message.channel.id === route.channelId) return undefined;
  let channel: Channel | null | undefined;
  try {
    channel =
      message.client.channels.cache.get(route.channelId) ?? (await message.client.channels.fetch(route.channelId));
  } catch (error) {
    logger.warn(`linkfix: tweet route channel ${route.channelId} could not be fetched; reposting in place:`, error);
    return undefined;
  }
  if (!channel || !('guildId' in channel) || channel.guildId !== message.guildId) {
    logger.warn(`linkfix: tweet route channel ${route.channelId} is not in this server; reposting in place`);
    return undefined;
  }
  const target = webhookTargetOf(channel);
  if (!target) {
    logger.warn(`linkfix: tweet route channel ${route.channelId} can't host a webhook repost; reposting in place`);
    return undefined;
  }
  const me = message.guild?.members.me;
  if (me && !target.channel.permissionsFor(me).has(PermissionFlagsBits.ManageWebhooks)) {
    logger.warn(`linkfix: the bot lacks ManageWebhooks in tweet route channel ${route.channelId}; reposting in place`);
    return undefined;
  }
  return target;
}
