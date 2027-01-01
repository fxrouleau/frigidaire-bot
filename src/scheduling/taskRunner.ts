// Runs scheduled tasks when they come due. Called by the scheduler on every tick; the chat turn itself is the
// agent's (AgentOrchestrator.runTask), passed in so this stays free of it and tests can script it.
//
//   - A run that failed before it did anything (a model outage, mostly) is tried again with growing delays.
//     One that had already used a tool is not: it might post the same poll twice.
//   - A one-off that can't be done says so in its channel. A repeating task just moves on to its next time,
//     and is given up on after MAX_FAILED_RUNS failures in a row.
//   - After downtime a one-off still runs, late, and is told so. A repeating task only makes up a run it
//     missed by less than CATCH_UP_MS: this morning's news is no use at midnight.
import {
  type Client,
  type GuildMember,
  type GuildTextBasedChannel,
  type Message,
  RESTJSONErrorCodes,
} from 'discord.js';
import { currentName } from '../ai/people';
import { sendToReportChannel } from '../ai/reportChannel';
import type { TaskOutcome, TaskTurn } from '../ai/types';
import { config } from '../config';
import { accountIdsFor } from '../linkedAccounts';
import { logger } from '../logger';
import { describeError, discordErrorCode, fetchPostableChannel, isPermanentChannelError } from './discord';
import { createTaskMessage } from './taskMessage';
import {
  cancelTask,
  claimTask,
  failTask,
  finishRun,
  getTask,
  listDueTasks,
  nextOccurrence,
  releaseOrphanedRuns,
  retryRun,
  type ScheduledTask,
  skipMissed,
} from './taskStore';
import { describeEt, formatDuration } from './time';

const MINUTE_MS = 60_000;
/** Delays before trying a failed occurrence again; the try after the last one is final. */
const RETRY_DELAYS_MS = [MINUTE_MS, 5 * MINUTE_MS, 15 * MINUTE_MS, 60 * MINUTE_MS];
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
/** A repeating task that fails this many occurrences in a row is given up on. */
export const MAX_FAILED_RUNS = 5;
/** How late a repeating task's missed run is still worth doing. */
export const CATCH_UP_MS = 2 * 60 * MINUTE_MS;
/** A run this late tells the model so. */
const LATE_NOTE_MS = 5 * MINUTE_MS;
/** Task turns under way at once, over all channels. */
const MAX_CONCURRENT_RUNS = 3;
const QUOTED_INSTRUCTIONS_CHARS = 200;

/** Runs one chat turn for a task; never rejects. */
export type RunTaskTurn = (message: Message, task: TaskTurn) => Promise<TaskOutcome>;

export type TaskRunnerOptions = {
  client: Client;
  runTurn: RunTaskTurn;
  /** When this process started: a run claimed before it was cut off. */
  startedAt: number;
  now?: () => number;
};

/** Every account of these members (side accounts included), as mention tokens. */
function mentionsOf(userIds: string[]): string[] {
  return [...new Set(userIds.flatMap((id) => accountIdsFor(id)))].map((id) => `<@${id}>`);
}

export function quoteInstructions(task: Pick<ScheduledTask, 'instructions'>): string {
  const text = task.instructions.replace(/\s+/g, ' ');
  return text.length <= QUOTED_INSTRUCTIONS_CHARS ? text : `${text.slice(0, QUOTED_INSTRUCTIONS_CHARS - 1).trimEnd()}…`;
}

/** What the model reads when a task comes due. */
export function renderTaskPrompt(task: ScheduledTask, now: number): string {
  const lateMs = now - task.nextRunAt;
  const next = nextOccurrence(task, now);
  const lines = [
    `[Scheduled task #${task.id}, due ${describeEt(new Date(task.nextRunAt))}${
      lateMs > LATE_NOTE_MS ? `: you're running it ${formatDuration(lateMs)} late, so mind what that changes` : ''
    }]`,
    `Asked for by ${currentName(task.requesterId, task.requesterName)} (id:${task.requesterId}) on ${describeEt(new Date(task.createdAt))}.`,
  ];
  if (task.cron) {
    lines.push(
      next === undefined
        ? 'It repeats, and this is its last run.'
        : `It repeats (cron "${task.cron}", Eastern); next run ${describeEt(new Date(next))}.`,
    );
  }
  if (task.pingIds.length > 0) {
    lines.push(`Your post pings: ${task.pingIds.map((id) => currentName(id, `<@${id}>`)).join(', ')}.`);
  }
  lines.push('Instructions:', task.instructions);
  return lines.join('\n');
}

/**
 * The post: whoever it pings, the model's answer, and a small line saying why the bot is talking. `stopped`: the
 * task was cancelled during the run (a repeating check that is done cancels itself), so there is no next one.
 */
export function renderTaskPost(task: ScheduledTask, answer: string, now: number, stopped = false): string {
  const text = answer.trim();
  const mentions = mentionsOf(task.pingIds).filter((mention) => !text.includes(mention));
  // A longer answer may open with a heading or a list, which only works at the start of a line.
  const body = [mentions.join(' '), text].filter((part) => part.length > 0).join(text.includes('\n') ? '\n' : ' ');
  const next = stopped ? undefined : nextOccurrence(task, now);
  const footer = [
    `⏰ scheduled by ${currentName(task.requesterId, task.requesterName)}`,
    `task #${task.id}`,
    ...(next !== undefined ? [`next ${describeEt(new Date(next))}`] : []),
  ].join(' · ');
  return [body, `-# ${footer}`].filter((part) => part.length > 0).join('\n');
}

export class TaskRunner {
  private readonly now: () => number;
  private running = 0;

  constructor(private readonly opts: TaskRunnerOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Starts every due task there is room for and resolves when those are over. */
  async run(): Promise<void> {
    if (!config.tasks.enabled) return;
    const now = this.now();
    const orphaned = releaseOrphanedRuns(this.opts.startedAt);
    if (orphaned > 0) logger.warn(`tasks: ${orphaned} run(s) were cut off by a restart; running them again.`);

    const started: Promise<void>[] = [];
    for (const due of listDueTasks(now)) {
      if (due.cron && due.attempts === 0 && now - due.nextRunAt > CATCH_UP_MS) {
        const next = nextOccurrence(due, now);
        skipMissed(due.id, next);
        logger.info(`tasks: #${due.id} missed its run of ${describeEt(new Date(due.nextRunAt))}; ${nextText(next)}.`);
        continue;
      }
      if (this.running >= MAX_CONCURRENT_RUNS) break;
      const task = claimTask(due.id, now);
      if (!task) continue;
      this.running++;
      started.push(
        this.execute(task).finally(() => {
          this.running--;
        }),
      );
    }
    await Promise.all(started);
  }

  private async execute(task: ScheduledTask): Promise<void> {
    try {
      const outcome = await this.attempt(task);
      if (outcome) await this.settle(task, outcome);
    } catch (error) {
      // Only the bookkeeping can throw; the row stays claimed until the next start puts it back.
      logger.error(`tasks: recording the run of #${task.id} failed:`, error);
    }
  }

  /** One try at the task's turn; undefined when the task is off (the member it ran for has left). */
  private async attempt(task: ScheduledTask): Promise<TaskOutcome | undefined> {
    // Only a run that took the whole process down gets here without a recorded failure.
    if (task.attempts > MAX_ATTEMPTS) {
      return { status: 'failed', error: 'the bot went down every time it ran', retryable: false };
    }
    let channel: GuildTextBasedChannel;
    let member: GuildMember | undefined;
    try {
      channel = (await fetchPostableChannel(this.opts.client, task.channelId)) as unknown as GuildTextBasedChannel;
      member = await this.findMember(channel, task.requesterId);
    } catch (error) {
      return { status: 'failed', error: describeError(error), retryable: !isPermanentChannelError(error) };
    }
    if (!member) {
      cancelTask(task.id, 'left the server');
      logger.info(`tasks: #${task.id} cancelled: ${task.requesterId}, who asked for it, left the server.`);
      return undefined;
    }

    const now = this.now();
    return this.opts.runTurn(createTaskMessage({ channel, member, content: task.instructions, now }), {
      id: task.id,
      chain: task.chain,
      sourceUrl: task.sourceUrl,
      prompt: renderTaskPrompt(task, now),
      render: (answer) => renderTaskPost(task, answer, now, getTask(task.id)?.status === 'cancelled'),
    });
  }

  /** The member behind a main account id, on whichever of their accounts is in the server. */
  private async findMember(channel: GuildTextBasedChannel, userId: string): Promise<GuildMember | undefined> {
    for (const id of accountIdsFor(userId)) {
      try {
        return await channel.guild.members.fetch(id);
      } catch (error) {
        const code = discordErrorCode(error);
        if (code !== RESTJSONErrorCodes.UnknownMember && code !== RESTJSONErrorCodes.UnknownUser) throw error;
      }
    }
    return undefined;
  }

  private async settle(task: ScheduledTask, outcome: TaskOutcome): Promise<void> {
    const now = this.now();
    const next = nextOccurrence(task, now);
    if (outcome.status !== 'failed') {
      finishRun(task.id, { now, next, failedRuns: 0 });
      logger.info(
        `tasks: #${task.id} ${outcome.status === 'posted' ? 'posted' : 'had nothing to post'}; ${nextText(next)}.`,
      );
      return;
    }

    const delay = RETRY_DELAYS_MS[task.attempts - 1];
    if (outcome.retryable && delay !== undefined && (next === undefined || now + delay < next)) {
      retryRun(task.id, outcome.error, now + delay);
      logger.warn(`tasks: #${task.id} failed (attempt ${task.attempts}), retrying: ${outcome.error}`);
      return;
    }
    const failedRuns = task.failedRuns + 1;
    if (next !== undefined && failedRuns < MAX_FAILED_RUNS) {
      finishRun(task.id, { now, next, failedRuns, error: outcome.error });
      logger.warn(`tasks: #${task.id} failed (${failedRuns} in a row); ${nextText(next)}: ${outcome.error}`);
      return;
    }
    logger.warn(`tasks: giving up on #${task.id}: ${outcome.error}`);
    if (failTask(task.id, outcome.error, now)) await this.announceFailure(task, next !== undefined, outcome.error);
  }

  /** Tells the member (in the task's channel) and the owner (report channel) that a task won't happen. */
  private async announceFailure(task: ScheduledTask, repeating: boolean, reason: string): Promise<void> {
    const userIds = accountIdsFor(task.requesterId);
    const what = `"${quoteInstructions(task)}"`;
    const text = repeating
      ? `I'm dropping a scheduled task, it choked ${MAX_FAILED_RUNS} times in a row: ${what}. set it up again if you still want it`
      : `I had this scheduled and I choked: ${what}. ask me again if it still matters`;
    try {
      const channel = await fetchPostableChannel(this.opts.client, task.channelId);
      await channel.send({
        content: `⏰ ${userIds.map((id) => `<@${id}>`).join(' ')} ${text}\n-# task #${task.id}`,
        allowedMentions: { parse: [], users: userIds },
      });
    } catch (error) {
      logger.warn(`tasks: couldn't say in ${task.channelId} that #${task.id} failed:`, error);
    }
    await sendToReportChannel(this.opts.client, `-# ⏰ scheduled task #${task.id} failed for good: ${reason}`);
  }
}

function nextText(next: number | undefined): string {
  return next === undefined ? 'no further runs' : `next run ${describeEt(new Date(next))}`;
}
