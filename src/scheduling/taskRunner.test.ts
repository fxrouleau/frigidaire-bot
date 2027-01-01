import type { Message } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMemoryStoreForTesting } from '../ai/memory';
import { MemoryStore } from '../ai/memory/memoryStore';
import type { TaskOutcome, TaskTurn } from '../ai/types';
import { BotDb, setBotDbForTesting } from '../storage/botDb';
import { createSchedulingClient, createTaskChannel, discordError } from '../test-support/fakeScheduling';
import { CATCH_UP_MS, MAX_ATTEMPTS, MAX_FAILED_RUNS, TaskRunner, renderTaskPost, renderTaskPrompt } from './taskRunner';
import { type NewTask, type ScheduledTask, cancelTask, claimTask, getTask, insertTask, releaseOrphanedRuns } from './taskStore';

const ALICE = '200000000000000001';
const BOB = '200000000000000002';
const CHANNEL = '555000000000000001';
const MINUTE = 60_000;
// Friday 2026-09-25 14:00 EDT
const NOW = Date.UTC(2026, 8, 25, 18, 0, 0);
const START = NOW - 3_600_000;

function newTask(overrides: Partial<NewTask> = {}): NewTask {
  return {
    guildId: 'guild-1',
    channelId: CHANNEL,
    requesterId: ALICE,
    requesterName: 'Alice',
    pingIds: [],
    instructions: 'Check whether the servers are back.',
    cron: null,
    untilAt: null,
    nextRunAt: NOW - 1000,
    chain: 0,
    sourceUrl: 'https://discord.com/channels/guild-1/channel-1/msg-1',
    createdAt: NOW - 30 * MINUTE,
    ...overrides,
  };
}

const daily = (overrides: Partial<NewTask> = {}) => newTask({ cron: '0 14 * * *', nextRunAt: NOW, ...overrides });
const TOMORROW = NOW + 24 * 60 * MINUTE;

const posted: TaskOutcome = { status: 'posted' };
const outage: TaskOutcome = { status: 'failed', error: 'model is down', retryable: true };
const halfDone: TaskOutcome = { status: 'failed', error: 'died after a tool', retryable: false };

/** A runner over one channel, with a movable clock and scripted turns (the last outcome repeats). */
function setup(outcomes: TaskOutcome[], opts: { members?: string[]; channelError?: Error } = {}) {
  const members = (opts.members ?? [ALICE, BOB]).map((id) => ({ id, displayName: id === ALICE ? 'Alice' : 'Bob' }));
  const target = createTaskChannel({ id: CHANNEL, members });
  const { client } = createSchedulingClient({ [CHANNEL]: target.channel });
  if (opts.channelError) {
    Object.assign(client.channels, { fetch: () => Promise.reject(opts.channelError) });
  }
  const turns: Array<{ message: Message; task: TaskTurn }> = [];
  const clock = { now: NOW };
  const runner = new TaskRunner({
    client,
    startedAt: START,
    now: () => clock.now,
    runTurn: async (message, task) => {
      turns.push({ message, task });
      return outcomes.length > 1 ? (outcomes.shift() as TaskOutcome) : outcomes[0];
    },
  });
  return { runner, turns, clock, sent: target.sent, channel: target.channel };
}

beforeEach(() => {
  setBotDbForTesting(new BotDb(':memory:'));
  setMemoryStoreForTesting(new MemoryStore(':memory:'));
  vi.stubEnv('TASKS_ENABLED', '');
  vi.stubEnv('REPORT_CHANNEL_ID', '');
  vi.stubEnv('LINKED_ACCOUNTS', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  setBotDbForTesting(undefined);
  setMemoryStoreForTesting(undefined);
});

describe('running due tasks', () => {
  it('runs a one-off once, as the member who asked, in its channel', async () => {
    const { runner, turns, channel } = setup([posted]);
    const due = insertTask(newTask());
    const later = insertTask(newTask({ nextRunAt: NOW + 1 }));

    await runner.run();
    await runner.run();

    expect(turns).toHaveLength(1);
    const { message, task } = turns[0];
    expect(task.id).toBe(due);
    expect(message.author.id).toBe(ALICE);
    expect(message.member?.displayName).toBe('Alice');
    expect(message.channel).toBe(channel);
    expect(message.content).toBe('Check whether the servers are back.');
    // An id from now: history reads ("before this message") reach up to this moment.
    expect(Number((BigInt(message.id) >> 22n) + 1420070400000n)).toBe(NOW);
    expect(getTask(due)?.status).toBe('done');
    expect(getTask(later)?.status).toBe('active');
  });

  it('moves a repeating task on to its next time, whether it posted or not', async () => {
    const { runner, turns, clock } = setup([posted, { status: 'silent' }]);
    const id = insertTask(daily());

    await runner.run();
    expect(getTask(id)).toMatchObject({ status: 'active', nextRunAt: TOMORROW, attempts: 0 });

    clock.now = TOMORROW + 20_000;
    await runner.run();
    expect(turns).toHaveLength(2);
    expect(getTask(id)).toMatchObject({ status: 'active', nextRunAt: TOMORROW + 24 * 60 * MINUTE });
  });

  it('finishes a repeating task when its end has passed', async () => {
    const { runner } = setup([posted]);
    const id = insertTask(daily({ untilAt: TOMORROW - 1 }));
    await runner.run();
    expect(getTask(id)?.status).toBe('done');
  });

  it('never runs the same task twice at once, and keeps a slow one from holding up the rest', async () => {
    const { runner, turns } = setup([posted]);
    const slow = insertTask(newTask());
    claimTask(slow, NOW); // still under way from an earlier tick
    const other = insertTask(newTask());
    await runner.run();
    expect(turns.map((t) => t.task.id)).toEqual([other]);
    expect(getTask(slow)?.status).toBe('running');
  });

  it('leaves a task cancelled during its own run cancelled', async () => {
    const { runner, turns } = setup([posted]);
    const id = insertTask(daily());
    const run = runner.run();
    cancelTask(id, ALICE);
    await run;
    expect(getTask(id)?.status).toBe('cancelled');
    expect(turns[0].task.render('servers are back')).toBe(`servers are back\n-# ⏰ scheduled by Alice · task #${id}`);
  });

  it('does nothing while tasks are switched off', async () => {
    vi.stubEnv('TASKS_ENABLED', 'false');
    const { runner, turns } = setup([posted]);
    const id = insertTask(newTask());
    await runner.run();
    expect(turns).toHaveLength(0);
    expect(getTask(id)?.status).toBe('active');
  });
});

describe('downtime', () => {
  it('runs a one-off late and says so to the model', async () => {
    const { runner, turns } = setup([posted]);
    insertTask(newTask({ nextRunAt: NOW - 5 * 60 * MINUTE }));
    await runner.run();
    expect(turns[0].task.prompt).toContain("you're running it 5h late");
  });

  it('makes up a repeating run it just missed, and skips one from long ago', async () => {
    const { runner, turns } = setup([posted]);
    const recent = insertTask(daily({ cron: '0 13 * * *', nextRunAt: NOW - 60 * MINUTE }));
    const old = insertTask(daily({ cron: '0 9 * * *', nextRunAt: NOW - CATCH_UP_MS - 3 * 60 * MINUTE }));
    await runner.run();
    expect(turns.map((t) => t.task.id)).toEqual([recent]);
    // 9 AM tomorrow.
    expect(getTask(old)).toMatchObject({ status: 'active', nextRunAt: Date.UTC(2026, 8, 26, 13) });
  });

  it('runs a task again that a restart cut off', async () => {
    const { runner, turns } = setup([posted]);
    const id = insertTask(newTask({ nextRunAt: START - 2 * MINUTE }));
    claimTask(id, START - MINUTE);
    await runner.run();
    expect(turns).toHaveLength(1);
    expect(getTask(id)?.status).toBe('done');
  });

  it('gives up on a task that keeps taking the bot down', async () => {
    const { runner, turns, sent } = setup([posted]);
    const id = insertTask(newTask({ nextRunAt: START - 2 * MINUTE }));
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      releaseOrphanedRuns(START); // what each new process does first
      claimTask(id, START - MINUTE);
    }
    await runner.run();
    expect(turns).toHaveLength(0);
    expect(getTask(id)?.status).toBe('failed');
    expect(sent).toHaveLength(1);
  });
});

describe('failures', () => {
  it('tries a one-off again after an outage, then tells its member', async () => {
    const { runner, turns, clock, sent } = setup([outage]);
    const id = insertTask(newTask());
    for (const wait of [0, 1, 5, 15, 60]) {
      clock.now += wait * MINUTE;
      await runner.run();
      await runner.run(); // not due again before its delay is over
    }
    expect(turns).toHaveLength(MAX_ATTEMPTS);
    expect(getTask(id)?.status).toBe('failed');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(`<@${ALICE}>`);
    expect(sent[0]).toContain('Check whether the servers are back.');
  });

  it("doesn't repeat a run that had already done something", async () => {
    const { runner, turns, clock } = setup([halfDone]);
    const id = insertTask(newTask());
    await runner.run();
    clock.now += 120 * MINUTE;
    await runner.run();
    expect(turns).toHaveLength(1);
    expect(getTask(id)?.status).toBe('failed');
  });

  it('keeps a repeating task going through a failure, and a good run clears the count', async () => {
    const { runner, clock, sent } = setup([halfDone, halfDone, posted]);
    const id = insertTask(daily());
    await runner.run();
    clock.now = TOMORROW;
    await runner.run();
    expect(getTask(id)).toMatchObject({ status: 'active', failedRuns: 2 });
    clock.now += 24 * 60 * MINUTE;
    await runner.run();
    expect(getTask(id)).toMatchObject({ status: 'active', failedRuns: 0 });
    expect(sent).toHaveLength(0);
  });

  it('drops a repeating task that keeps failing, and says so once', async () => {
    const { runner, turns, clock, sent } = setup([halfDone]);
    const id = insertTask(daily());
    for (let i = 0; i < MAX_FAILED_RUNS + 1; i++) {
      await runner.run();
      clock.now += 24 * 60 * MINUTE;
    }
    expect(turns).toHaveLength(MAX_FAILED_RUNS);
    expect(getTask(id)?.status).toBe('failed');
    expect(sent).toHaveLength(1);
  });

  it("doesn't pay for a turn whose channel is gone", async () => {
    const { runner, turns } = setup([posted], { channelError: discordError(10003, 'Unknown Channel') });
    const id = insertTask(newTask());
    await runner.run();
    expect(turns).toHaveLength(0);
    expect(getTask(id)?.status).toBe('failed');
  });

  it('waits out a Discord hiccup', async () => {
    const { runner, turns } = setup([posted], { channelError: new Error('socket hang up') });
    const id = insertTask(newTask());
    await runner.run();
    expect(turns).toHaveLength(0);
    expect(getTask(id)?.status).toBe('active');
  });

  it('drops the tasks of someone who left the server', async () => {
    const { runner, turns, sent } = setup([posted], { members: [BOB] });
    const id = insertTask(daily());
    await runner.run();
    expect(turns).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(getTask(id)?.status).toBe('cancelled');
  });
});

describe('rendering', () => {
  const task = (overrides: Partial<NewTask> = {}): ScheduledTask => ({
    ...newTask(overrides),
    id: 7,
    status: 'running',
    attempts: 1,
    failedRuns: 0,
  });

  it('gives the model the task, who asked, when it repeats and who it pings', () => {
    const prompt = renderTaskPrompt(task({ cron: '0 14 * * *', nextRunAt: NOW, pingIds: [BOB] }), NOW + 10_000);
    expect(prompt).toBe(
      [
        '[Scheduled task #7, due Fri 2026-09-25 14:00 ET]',
        `Asked for by Alice (id:${ALICE}) on Fri 2026-09-25 13:30 ET.`,
        'It repeats (cron "0 14 * * *", Eastern); next run Sat 2026-09-26 14:00 ET.',
        `Your post pings: <@${BOB}>.`,
        'Instructions:',
        'Check whether the servers are back.',
      ].join('\n'),
    );
  });

  it('puts the pings in front and where it came from underneath', () => {
    expect(renderTaskPost(task({ pingIds: [BOB] }), 'still down', NOW)).toBe(
      `<@${BOB}> still down\n-# ⏰ scheduled by Alice · task #7`,
    );
    expect(renderTaskPost(task({ cron: '0 14 * * *' }), 'morning', NOW)).toContain('· next Sat 2026-09-26 14:00 ET');
  });

  it("doesn't ping twice, and keeps a leading heading at the start of its line", () => {
    expect(renderTaskPost(task({ pingIds: [BOB] }), `yo <@${BOB}> wake up`, NOW)).toMatch(/^yo /);
    expect(renderTaskPost(task({ pingIds: [BOB] }), '# News\n- a', NOW)).toMatch(new RegExp(`^<@${BOB}>\n# News\n`));
  });

  it('pings a linked side account too', () => {
    vi.stubEnv('LINKED_ACCOUNTS', `200000000000000009:${BOB}`);
    expect(renderTaskPost(task({ pingIds: [BOB] }), 'hey', NOW)).toMatch(
      new RegExp(`^<@${BOB}> <@200000000000000009> hey`),
    );
  });
});
