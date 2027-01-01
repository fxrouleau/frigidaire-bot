// A turn a scheduled task runs: it posts in the channel instead of replying, may post nothing, never says it
// broke, and shares the channel's queue and window with everyone's turns. Driven through the scheduler, so the
// stand-in message and the store are the real ones.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../logger';
import { Scheduler } from '../scheduling/scheduler';
import { getTask, insertTask } from '../scheduling/taskStore';
import { BotDb, setBotDbForTesting } from '../storage/botDb';
import { createFakeMessage } from '../test-support/fakeDiscord';
import {
  FakeProvider,
  type ScriptStep,
  errorStep,
  textResponse,
  toolCallResponse,
} from '../test-support/fakeProvider';
import { createSchedulingClient, createTaskChannel } from '../test-support/fakeScheduling';
import { AgentOrchestrator, SCHEDULED_TASK_NOTE } from './agent';
import { setMemoryStoreForTesting } from './memory';
import { MemoryStore } from './memory/memoryStore';
import type { ConversationEntry, ToolDefinition } from './types';

const CHANNEL = '555000000000000001';
const BOT = 'bot-1';
const DALE = '100000000000000001';
// Friday 2026-09-25 14:00 EDT, and ids of messages around it.
const NOW = Date.UTC(2026, 8, 25, 18, 0, 0);
const idAt = (ms: number) => String(BigInt(ms - 1420070400000) << 22n);

const noop = (name: string, extra: Partial<ToolDefinition> = {}): ToolDefinition => ({
  name,
  description: name,
  parameters: { type: 'object', properties: {} },
  handler: async () => 'done',
  ...extra,
});
const TOOLS = [noop('look_up'), noop('react', { needsMember: true })];

function setup(script: ScriptStep[], history: Parameters<typeof createFakeMessage>[0][] = []) {
  const provider = new FakeProvider(script, {
    supportedTools: TOOLS.map((t) => ({ name: t.name, type: 'function', hostHandled: true })),
  });
  const agent = new AgentOrchestrator({
    resolveProvider: () => provider,
    tools: TOOLS,
    timeoutMs: 60_000,
    enrichers: [],
    contextLengths: { get: async () => undefined },
    channelNotes: () => ({ notes: {}, invalid: false }),
  });
  const log = history.map((m) => createFakeMessage({ channelId: CHANNEL, ...m }).message);
  const target = createTaskChannel({ id: CHANNEL, members: [{ id: DALE, displayName: 'Dale' }], history: log });
  const { client } = createSchedulingClient({ [CHANNEL]: target.channel });
  const scheduler = new Scheduler({ client, runTaskTurn: (message, task) => agent.runTask(message, task) });
  return { provider, agent, scheduler, sent: target.sent, log };
}

function schedule(overrides: Partial<Parameters<typeof insertTask>[0]> = {}): number {
  return insertTask({
    guildId: 'guild-1',
    channelId: CHANNEL,
    requesterId: DALE,
    requesterName: 'Dale',
    pingIds: [DALE],
    instructions: 'Check if the servers are back. Only post if they are.',
    cron: null,
    untilAt: null,
    nextRunAt: NOW - 1000,
    chain: 0,
    sourceUrl: null,
    createdAt: NOW - 3_600_000,
    ...overrides,
  });
}

function mention(content: string, at: number, log: Parameters<typeof createFakeMessage>[0] = {}) {
  return createFakeMessage({
    channelId: CHANNEL,
    messageId: idAt(at),
    authorId: DALE,
    authorDisplayName: 'Dale',
    content: `<@${BOT}> ${content}`,
    channelMessages: [],
    ...log,
  });
}

function textOf(entry: ConversationEntry | undefined): string {
  if (entry?.kind !== 'message') return '';
  return entry.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n');
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  setMemoryStoreForTesting(new MemoryStore(':memory:'));
  setBotDbForTesting(new BotDb(':memory:'));
  vi.stubEnv('DEBUG_CAPTURE', '0');
  vi.stubEnv('TASKS_ENABLED', '');
  vi.stubEnv('REPORT_CHANNEL_ID', '');
  vi.stubEnv('LINKED_ACCOUNTS', '');
  for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(logger, level).mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setMemoryStoreForTesting(undefined);
  setBotDbForTesting(undefined);
});

describe('a scheduled turn', () => {
  it('reads the channel, carries out its instructions and posts in the channel', async () => {
    const { provider, scheduler, sent } = setup(
      [toolCallResponse([{ id: 'c1', name: 'look_up', arguments: {} }]), textResponse('servers are back')],
      [{ messageId: idAt(NOW - 60_000), authorId: DALE, authorDisplayName: 'Dale', content: 'still dead lol' }],
    );
    const id = schedule();

    await scheduler.tick();

    expect(sent).toEqual([`<@${DALE}> servers are back\n-# ⏰ scheduled by Dale · task #${id}`]);
    expect(getTask(id)?.status).toBe('done');
    const [first] = provider.calls;
    expect(first.messages.map(textOf).join('\n')).toContain('still dead lol');
    expect(textOf(first.messages.at(-2))).toContain(SCHEDULED_TASK_NOTE);
    expect(textOf(first.messages.at(-1))).toMatch(/^\[Scheduled task #1, due .*\nInstructions:\nCheck if the servers/s);
    expect(first.feature).toBe('scheduled_task');
  });

  it("isn't offered the tools that act on a member's own message", async () => {
    const { provider, agent, scheduler } = setup([textResponse('ok'), textResponse('hi')]);
    schedule();
    await scheduler.tick();
    await agent.handleMention(mention('hey', NOW + 1000).message);
    expect(provider.calls[0].tools.map((t) => t.name)).toEqual(['look_up']);
    expect(provider.calls[1].tools.map((t) => t.name)).toEqual(['look_up', 'react']);
    expect(provider.calls[1].feature).toBeUndefined();
  });

  it.each(['[silent]', 'Still down. **[SILENT]**'])('posts nothing and leaves no trace on %j', async (answer) => {
    const { provider, agent, scheduler, sent } = setup([textResponse(answer), textResponse('hi')]);
    const id = schedule();

    await scheduler.tick();

    expect(sent).toEqual([]);
    expect(getTask(id)?.status).toBe('done');
    await agent.handleMention(mention('you there?', NOW + 1000).message);
    expect(provider.calls[1].messages.map(textOf).join('\n')).not.toMatch(/Scheduled task #|\[silent\]/i);
  });

  it('stays in the window, so a question about the post makes sense', async () => {
    const { provider, agent, scheduler } = setup([textResponse('servers are back'), textResponse('since noon')]);
    schedule();
    await scheduler.tick();
    const between = createFakeMessage({
      channelId: CHANNEL,
      messageId: idAt(NOW + 500),
      authorId: '100000000000000002',
      authorDisplayName: 'Bob',
      content: 'finally',
    });

    await agent.handleMention(mention('since when?', NOW + 1000, { channelMessages: [between.message] }).message);

    const shown = provider.calls[1].messages.map(textOf);
    expect(shown).toContain('servers are back');
    expect(shown.filter((line) => line.includes('finally'))).toHaveLength(1);
  });

  it('never posts an error line, and is tried again when nothing had happened yet', async () => {
    const { scheduler, sent } = setup([errorStep('503'), textResponse('servers are back')]);
    const id = schedule();

    await scheduler.tick();
    expect(sent).toEqual([]);
    expect(getTask(id)?.status).toBe('active');

    vi.setSystemTime(NOW + 61_000);
    await scheduler.tick();
    expect(sent).toHaveLength(1);
    expect(getTask(id)?.status).toBe('done');
  });

  it('counts an empty answer as a failure, and a failure after a tool as final', async () => {
    const empty = setup([{ toolCalls: [], outputEntries: [] }]);
    const first = schedule();
    await empty.scheduler.tick();
    expect(getTask(first)?.status).toBe('active');
    expect(empty.sent).toEqual([]);

    setBotDbForTesting(new BotDb(':memory:'));
    const broken = setup([toolCallResponse([{ id: 'c1', name: 'look_up', arguments: {} }]), errorStep('503')]);
    const second = schedule();
    await broken.scheduler.tick();
    expect(getTask(second)?.status).toBe('failed');
    expect(broken.sent.join()).toContain('I had this scheduled and I choked');
  });

  it("keeps the member's messages out of the run: they get their own turn after it", async () => {
    let finish: (() => void) | undefined;
    const { provider, agent, scheduler, sent } = setup([
      () =>
        new Promise((resolve) => {
          finish = () => resolve(textResponse('servers are back'));
        }),
      textResponse('hi'),
    ]);
    schedule();
    const tick = scheduler.tick();
    await vi.waitFor(() => expect(finish).toBeDefined());
    const question = mention('you there?', NOW + 1000);
    const answered = agent.handleMention(question.message);
    finish?.();
    await Promise.all([tick, answered]);

    expect(sent).toHaveLength(1);
    expect(provider.calls).toHaveLength(2);
    expect(question.recorders.reply.calls).toEqual([['hi']]);
  });
});
