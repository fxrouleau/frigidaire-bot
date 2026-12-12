import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseTweetHandles } from '../config';
import { matchTweetRoute, tweetAuthors } from './tweetRoutes';

const USER = '100000000000000001';
const CHANNEL = '200000000000000002';

describe('parseTweetHandles', () => {
  it('lowercases, drops a leading @, dedupes and rejects non-handles', () => {
    expect(parseTweetHandles(['@Some_Handle', 'other', 'some_handle', 'not-a-handle', 'way_too_long_handle_x'])).toEqual({
      handles: ['some_handle', 'other'],
      rejected: ['not-a-handle', 'way_too_long_handle_x'],
    });
  });
});

describe('tweetAuthors', () => {
  it('reads handles from twitter.com, x.com and fixer links, case-insensitively and deduplicated', () => {
    const text = [
      'https://twitter.com/Alpha/status/1',
      'https://mobile.x.com/beta/status/2?s=20',
      '||https://fxtwitter.com/ALPHA/status/3||',
      'https://vxtwitter.com/gamma/status/4/photo/1',
    ].join(' ');
    expect(tweetAuthors(text)).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('ignores other sites and non-status paths', () => {
    expect(tweetAuthors('https://example.com/alpha/status/1 https://x.com/alpha https://x.com/i/lists/5')).toEqual([]);
  });
});

describe('matchTweetRoute', () => {
  beforeEach(() => {
    vi.stubEnv('RAMBLE_USER_IDS', USER);
    vi.stubEnv('RAMBLE_CHANNEL_ID', CHANNEL);
    vi.stubEnv('RAMBLE_TWEET_HANDLES', 'handle_a,@Handle_B');
  });
  afterEach(() => vi.unstubAllEnvs());

  const msg = (authorId: string, content: string) =>
    ({ author: { id: authorId }, content }) as Parameters<typeof matchTweetRoute>[0];

  it('routes a ramble member linking a listed handle to the ramble channel', () => {
    expect(matchTweetRoute(msg(USER, 'https://x.com/HANDLE_A/status/1'))).toEqual({ handle: 'handle_a', channelId: CHANNEL });
    expect(matchTweetRoute(msg(USER, 'meh https://x.com/x/status/1 https://x.com/handle_b/status/2'))?.handle).toBe('handle_b');
  });

  it('leaves other members and other handles alone', () => {
    expect(matchTweetRoute(msg('100000000000000005', 'https://x.com/handle_a/status/1'))).toBeUndefined();
    expect(matchTweetRoute(msg(USER, 'https://x.com/handle_c/status/1'))).toBeUndefined();
  });

  it('is off without handles or without a ramble channel', () => {
    vi.stubEnv('RAMBLE_TWEET_HANDLES', '');
    expect(matchTweetRoute(msg(USER, 'https://x.com/handle_a/status/1'))).toBeUndefined();
    vi.stubEnv('RAMBLE_TWEET_HANDLES', 'handle_a');
    vi.stubEnv('RAMBLE_CHANNEL_ID', '');
    expect(matchTweetRoute(msg(USER, 'https://x.com/handle_a/status/1'))).toBeUndefined();
  });
});
