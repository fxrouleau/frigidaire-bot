import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimTask, getTask, insertTask, listOpenTasks } from '../../scheduling/taskStore';
import { BotDb, setBotDbForTesting } from '../../storage/botDb';
import { createFakeMessage } from '../../test-support/fakeDiscord';
import { setMemoryStoreForTesting } from '../memory';
import { MemoryStore } from '../memory/memoryStore';
import { toolDefinitions } from '../tools';
import { type TaskTurn, type ToolHandlerContext, createTurnEffects } from '../types';
import { MAX_CHAIN, MAX_OPEN_TASKS, taskTools } from './tasks';

const REMI = '600000000000000001';
const JASPER = '600000000000000002';
const STRANGER = '600000000000000003';
// Friday 2026-09-25 14:00 EDT
const NOW = new Date('2026-09-25T18:00:00Z');

type Options = Parameters<typeof createFakeMessage>[0] & { task?: TaskTurn };

function run(name: string, args: Record<string, unknown>, { task, ...opts }: Options = {}): Promise<string> {
  const tool = taskTools.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const { message } = createFakeMessage({ authorId: REMI, authorDisplayName: 'fridge enjoyer', messageId: '42', ...opts });
  const ctx = { message, channelId: message.channel.id, turn: createTurnEffects(), task };
  return tool.handler(ctx as unknown as ToolHandlerContext, args);
}

const taskTurn = (overrides: Partial<TaskTurn> = {}): TaskTurn => ({
  id: 1,
  chain: 0,
  sourceUrl: 'https://discord.com/channels/guild-1/channel-1/42',
  prompt: '',
  render: (answer) => answer,
  ...overrides,
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubEnv('TASKS_ENABLED', '');
  vi.stubEnv('BOT_OWNER_USER_IDS', STRANGER);
  setBotDbForTesting(new BotDb(':memory:'));
  const memory = new MemoryStore(':memory:');
  setMemoryStoreForTesting(memory);
  memory.upsertIdentity(REMI, 'fridge enjoyer');
  memory.upsertIdentity(JASPER, 'Wheelie');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  setBotDbForTesting(undefined);
  setMemoryStoreForTesting(undefined);
});

it('offers the task tools to the chat model', () => {
  expect(toolDefinitions.map((t) => t.name)).toEqual(
    expect.arrayContaining(['schedule_task', 'list_tasks', 'cancel_task']),
  );
});

describe('schedule_task', () => {
  it('schedules something after a delay', async () => {
    const result = await run('schedule_task', { instructions: 'check the servers', in_minutes: 60, ping: ['me'] });
    expect(result).toBe(
      'Task #1 scheduled: Fri 2026-09-25 15:00 ET (in 1h). It posts in this channel, pinging fridge enjoyer.',
    );
    expect(getTask(1)).toMatchObject({
      guildId: 'guild-1',
      channelId: 'channel-1',
      requesterId: REMI,
      pingIds: [REMI],
      instructions: 'check the servers',
      cron: null,
      nextRunAt: NOW.getTime() + 3_600_000,
      chain: 0,
      sourceUrl: 'https://discord.com/channels/guild-1/channel-1/42',
    });
  });

  it('schedules something at a date', async () => {
    expect(await run('schedule_task', { instructions: 'ask about the exam', at: '2026-10-02 18:00', ping: ['Wheelie'] })).toMatch(
      /^Task #1 scheduled: Fri 2026-10-02 18:00 ET .* pinging Wheelie\.$/,
    );
    expect(getTask(1)?.pingIds).toEqual([JASPER]);
  });

  it('schedules something repeating and shows when it runs', async () => {
    expect(await run('schedule_task', { instructions: 'ask who is playing', cron: '0 17 * * 5' })).toBe(
      'Task #1 scheduled: repeating; next runs Fri 2026-09-25 17:00 ET, Fri 2026-10-02 17:00 ET, Fri 2026-10-09 17:00 ET. It posts in this channel.',
    );
    expect(getTask(1)).toMatchObject({ cron: '0 17 * * 5', untilAt: null, nextRunAt: Date.UTC(2026, 8, 25, 21) });
  });

  it('stops repeating at the end of the "until" day', async () => {
    const result = await run('schedule_task', { instructions: 'x', cron: '0 17 * * 5', until: '2026-10-02' });
    expect(result).toContain('next runs Fri 2026-09-25 17:00 ET, Fri 2026-10-02 17:00 ET (until Fri 2026-10-02 23:59 ET)');
  });

  it.each([
    [{ instructions: ' ', in_minutes: 5 }, 'needs instructions'],
    [{ instructions: 'x'.repeat(2001), in_minutes: 5 }, 'keep them under 2000'],
    [{ instructions: 'x' }, 'Pass exactly one of'],
    [{ instructions: 'x', cron: '0 9 * * *', in_minutes: 5 }, 'only one of'],
    [{ instructions: 'x', at: '2026-09-25 13:00' }, 'is in the past'],
    [{ instructions: 'x', at: '2026-09-26' }, 'Include a clock time'],
    [{ instructions: 'x', in_minutes: 0.2 }, 'Tasks must be at least 1 minute out'],
    [{ instructions: 'x', cron: '*/5 * * * *' }, 'at most every 15 minutes'],
    [{ instructions: 'x', cron: 'fridays' }, 'five fields'],
    [{ instructions: 'x', cron: '0 9 * * *', until: 'soon' }, 'Couldn\'t read "until"'],
    [{ instructions: 'x', cron: '0 9 * * *', until: '2026-09-25' }, 'would never run'],
    [{ instructions: 'x', in_minutes: 5, until: '2026-10-01' }, 'only goes with "cron"'],
    [{ instructions: 'x', in_minutes: 5, ping: ['Gandalf'] }, 'I don\'t know who "Gandalf" is'],
  ])('refuses %j', async (args, reason) => {
    const result = await run('schedule_task', args);
    expect(result).toMatch(/^Not scheduled/);
    expect(result).toContain(reason);
    expect(listOpenTasks('channel-1')).toEqual([]);
  });

  it('caps the tasks one member has waiting', async () => {
    for (let i = 0; i < MAX_OPEN_TASKS; i++) await run('schedule_task', { instructions: `t${i}`, in_minutes: 5 });
    expect(await run('schedule_task', { instructions: 'more', in_minutes: 5 })).toContain(`already has ${MAX_OPEN_TASKS} tasks`);
    expect(await run('schedule_task', { instructions: 'mine', in_minutes: 5 }, { authorId: JASPER })).toMatch(/^Task #/);
  });

  it('is off with TASKS_ENABLED=false', async () => {
    vi.stubEnv('TASKS_ENABLED', 'false');
    expect(await run('schedule_task', { instructions: 'x', in_minutes: 5 })).toContain('switched off');
  });
});

describe('schedule_task from a scheduled run', () => {
  it('may schedule one more check, which counts as the next in the chain', async () => {
    const task = taskTurn({ chain: 2 });
    await run('schedule_task', { instructions: 'look again', in_minutes: 30 }, { task });
    expect(getTask(1)).toMatchObject({ chain: 3, requesterId: REMI, sourceUrl: task.sourceUrl });
  });

  it('can neither start a repeating task nor go on forever', async () => {
    expect(await run('schedule_task', { instructions: 'x', cron: '0 9 * * *' }, { task: taskTurn() })).toContain(
      'only a person can start a repeating task',
    );
    expect(
      await run('schedule_task', { instructions: 'x', in_minutes: 30 }, { task: taskTurn({ chain: MAX_CHAIN }) }),
    ).toContain(`rescheduled itself ${MAX_CHAIN} times`);
    expect(listOpenTasks('channel-1')).toEqual([]);
  });
});

describe('list_tasks', () => {
  it("lists this channel's tasks, soonest first", async () => {
    await run('schedule_task', { instructions: 'ask who is playing', cron: '0 17 * * 5' });
    await run('schedule_task', { instructions: 'check the servers', in_minutes: 60, ping: ['Wheelie'] });
    await run('schedule_task', { instructions: 'elsewhere', in_minutes: 60 }, { channelId: 'channel-2' });
    expect(await run('list_tasks', {})).toBe(
      [
        '2 scheduled task(s) in this channel (now Fri 2026-09-25 14:00 ET).',
        '#2 · Fri 2026-09-25 15:00 ET (in 1h) · set by fridge enjoyer · pings Wheelie · "check the servers"',
        '#1 · Fri 2026-09-25 17:00 ET (in 3h) · repeats: cron "0 17 * * 5" · set by fridge enjoyer · "ask who is playing"',
      ].join('\n'),
    );
  });

  it('says so when there are none', async () => {
    expect(await run('list_tasks', {})).toBe('No scheduled tasks in this channel.');
  });
});

describe('cancel_task', () => {
  beforeEach(async () => {
    await run('schedule_task', { instructions: 'ask who is playing', cron: '0 17 * * 5', ping: ['Wheelie'] });
  });

  it.each([
    ['the person who set it', REMI],
    ['someone it pings', JASPER],
    ['the bot owner', STRANGER],
  ])('lets %s cancel', async (_who, authorId) => {
    expect(await run('cancel_task', { id: '#1' }, { authorId })).toBe("Cancelled task #1; it won't run again.");
    expect(getTask(1)?.status).toBe('cancelled');
    expect(await run('cancel_task', { id: 1 }, { authorId })).toContain('already cancelled');
  });

  it('refuses anyone else, and ids that make no sense', async () => {
    vi.stubEnv('BOT_OWNER_USER_IDS', REMI);
    expect(await run('cancel_task', { id: 1 }, { authorId: STRANGER, authorDisplayName: 'Nobody' })).toContain(
      "Nobody can't cancel task #1",
    );
    expect(getTask(1)?.status).toBe('active');
    expect(await run('cancel_task', { id: 99 })).toBe("There's no task #99.");
    expect(await run('cancel_task', { id: 'all' })).toBe('Invalid task id.');
  });

  it('lets a run stop its own repeating task', async () => {
    claimTask(1, NOW.getTime());
    await run('cancel_task', { id: 1 }, { task: taskTurn() });
    expect(getTask(1)?.status).toBe('cancelled');
  });
});

it('stores tasks with ids that are never reused', () => {
  const base = { guildId: 'g', channelId: 'c', requesterId: REMI, requesterName: 'r', pingIds: [], instructions: 'x' };
  const rest = { cron: null, untilAt: null, nextRunAt: 0, chain: 0, sourceUrl: null, createdAt: 0 };
  const first = insertTask({ ...base, ...rest });
  expect(insertTask({ ...base, ...rest })).toBe(first + 1);
});
