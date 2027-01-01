// Scheduled tasks: schedule_task / list_tasks / cancel_task. A task is a note the bot leaves itself: when it
// comes due, the bot carries it out in a chat turn of its own and posts the result in the channel
// (src/scheduling/taskRunner.ts). One-off reminders with a fixed text stay with set_reminder.
import { isBotOwner } from '../../botOwner';
import { config } from '../../config';
import { logger } from '../../logger';
import { checkCron, MIN_REPEAT_MINUTES } from '../../scheduling/cron';
import { jumpLink } from '../../scheduling/discord';
import { quoteInstructions } from '../../scheduling/taskRunner';
import {
  cancelTask,
  countOpenTasks,
  getTask,
  insertTask,
  listOpenTasks,
  type ScheduledTask,
} from '../../scheduling/taskStore';
import { describeEt, relativeTo } from '../../scheduling/time';
import { buildPeopleDirectory, currentName, requesterOf, resolvePeopleRefs } from '../people';
import type { ToolDefinition, ToolHandlerContext } from '../types';
import { easternParts, easternWallClockToDate, parseEasternDateTime } from '../utils';
import { resolveDueTime, targetRefs } from './reminders';

/** Tasks one member may have waiting, over all channels: each run is a paid chat turn. */
export const MAX_OPEN_TASKS = 10;
/**
 * How many times in a row a run may schedule the next one itself ("not yet, I'll look again in an hour").
 * Without an end to it, a one-off could keep itself going forever with nobody asking.
 */
export const MAX_CHAIN = 24;
const MAX_INSTRUCTIONS_CHARS = 2000;
const MAX_PINGS = 10;
const MAX_LISTED = 25;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function text(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

type When = { ok: true; firstRun: Date; upcoming: Date[]; cron: string | null; untilAt: number | null };

/** `until` as an instant; a bare date counts to the end of that day. */
function parseUntil(raw: string): Date | undefined {
  const parsed = parseEasternDateTime(raw);
  if (!parsed || !DATE_ONLY.test(raw)) return parsed;
  const { year, month, day } = easternParts(parsed);
  return easternWallClockToDate(year, month, day, 23, 59, 59);
}

/** When the task runs, from exactly one of cron / at / in_minutes (and `until` for a repeating one). */
function resolveWhen(args: Record<string, unknown>, now: Date): When | { ok: false; error: string } {
  const cron = text(args.cron);
  const until = text(args.until);
  if (!cron) {
    if (until) return { ok: false, error: '"until" only goes with "cron" (a repeating task).' };
    const due = resolveDueTime(args.at, args.in_minutes, now, 'Tasks');
    return due.ok ? { ok: true, firstRun: due.dueAt, upcoming: [due.dueAt], cron: null, untilAt: null } : due;
  }

  if (text(args.at) || (args.in_minutes !== undefined && args.in_minutes !== null)) {
    return { ok: false, error: 'Pass only one of "cron", "at" and "in_minutes".' };
  }
  const checked = checkCron(cron, now);
  if (!checked.ok) return checked;
  let untilAt: number | null = null;
  if (until) {
    const end = parseUntil(until);
    if (!end)
      return { ok: false, error: `Couldn't read "until" (${until}): use "YYYY-MM-DD" or "YYYY-MM-DD HH:MM", Eastern.` };
    untilAt = end.getTime();
    if (checked.upcoming[0].getTime() > untilAt) {
      return {
        ok: false,
        error: `That would never run: it ends ${describeEt(end)}, before its first run on ${describeEt(checked.upcoming[0])}.`,
      };
    }
  }
  const upcoming = checked.upcoming.filter((run) => untilAt === null || run.getTime() <= untilAt);
  return { ok: true, firstRun: upcoming[0], upcoming, cron: checked.pattern, untilAt };
}

const scheduleTaskTool: ToolDefinition = {
  name: 'schedule_task',
  description:
    'Schedule something for yourself to do later in this channel, once or repeating. When the time comes you get your instructions back, carry them out with your tools (search, summaries, links, code, images…) and your answer is posted here. Use it for anything that repeats ("every Friday at 5 ask who\'s playing", "remind me every Tuesday to take the trash out"), anything to do or look up at a certain time ("in an hour check if the servers are back"), and coming back to someone ("tomorrow at 6 ask me how the exam went"). If you say you\'ll check back on something, schedule it: nothing else brings you back. Give exactly one of "cron", "at" and "in_minutes". The result states the resolved Eastern times: make sure they\'re what was meant, and tell them.',
  parameters: {
    type: 'object',
    properties: {
      instructions: {
        type: 'string',
        description:
          "A note to yourself: what to do when it runs. You will see the channel's recent messages then, but not today's conversation, so write down everything needed: names, links, what to look up, what the post should say. If it should only post in some cases (\"only if it's back up\"), say so.",
      },
      cron: {
        type: 'string',
        description: `For a repeating task: a five-field cron pattern "minute hour day-of-month month day-of-week" in Eastern time. "0 17 * * 5" = Fridays at 5 PM; "0 9 * * 1-5" = weekdays at 9 AM; "0 12 * * MON#1" = the first Monday of the month at noon; "0 9 L * *" = the last day of the month. At most every ${MIN_REPEAT_MINUTES} minutes.`,
      },
      at: {
        type: 'string',
        description: 'For a one-time task: when, as Eastern wall-clock time "YYYY-MM-DD HH:MM" (24h).',
      },
      in_minutes: {
        type: 'number',
        description:
          'For a one-time task: when, as minutes from now (at least 1). More reliable than "at" for "in 2 hours".',
      },
      until: {
        type: 'string',
        description:
          'With "cron" only: when to stop repeating, "YYYY-MM-DD" or "YYYY-MM-DD HH:MM" Eastern. Omit to go on until cancelled.',
      },
      ping: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Who the post pings: display names, nicknames, IRL names or @mentions; "me" is the person asking. Include them when it is for them (a reminder, an answer they\'re waiting for). Omit for a post to the whole channel.',
      },
    },
    required: ['instructions'],
    additionalProperties: false,
  },
  handler: async (ctx: ToolHandlerContext, args: Record<string, unknown>) => {
    if (!config.tasks.enabled) return 'Not scheduled: scheduled tasks are switched off right now.';
    const guildId = ctx.message.guildId;
    if (!guildId) return 'Not scheduled: tasks only work in server channels.';
    const instructions = text(args.instructions);
    if (!instructions) return 'Not scheduled: the task needs instructions.';
    if (instructions.length > MAX_INSTRUCTIONS_CHARS) {
      return `Not scheduled: the instructions are ${instructions.length} characters; keep them under ${MAX_INSTRUCTIONS_CHARS}.`;
    }

    const now = new Date();
    const when = resolveWhen(args, now);
    if (!when.ok) return `Not scheduled. ${when.error}`;
    if (ctx.task && when.cron) {
      return 'Not scheduled: only a person can start a repeating task, not a scheduled run. Use "at" or "in_minutes" for one more check.';
    }
    const chain = ctx.task ? ctx.task.chain + 1 : 0;
    if (chain > MAX_CHAIN) {
      return `Not scheduled: this has already rescheduled itself ${MAX_CHAIN} times. Wrap it up in your post and let them ask again.`;
    }

    const directory = buildPeopleDirectory(ctx.message);
    const requester = directory.requester ?? requesterOf(ctx.message);
    const refs = targetRefs(args.ping);
    const resolved = refs.length > 0 ? resolvePeopleRefs(refs, directory) : undefined;
    if (resolved && !resolved.ok) return `Not scheduled. ${resolved.error}`;
    const pinged = resolved?.people ?? [];
    if (pinged.length > MAX_PINGS) return `Not scheduled: a task can ping at most ${MAX_PINGS} people.`;

    // The run asking is still counted, and about to be over.
    if (countOpenTasks(requester.userId) - (ctx.task ? 1 : 0) >= MAX_OPEN_TASKS) {
      return `Not scheduled: ${requester.displayName} already has ${MAX_OPEN_TASKS} tasks waiting (the limit). Cancel one first.`;
    }

    const id = insertTask({
      guildId,
      channelId: ctx.channelId,
      requesterId: requester.userId,
      requesterName: requester.displayName,
      pingIds: pinged.map((person) => person.userId),
      instructions,
      cron: when.cron,
      untilAt: when.untilAt,
      nextRunAt: when.firstRun.getTime(),
      chain,
      sourceUrl: ctx.task ? ctx.task.sourceUrl : jumpLink(ctx.message),
      createdAt: now.getTime(),
    });
    logger.info(
      `tasks: #${id} scheduled by ${requester.userId}${when.cron ? ` (cron "${when.cron}")` : ''}, first run ${when.firstRun.toISOString()}.`,
    );
    const pings = pinged.length > 0 ? `, pinging ${pinged.map((person) => person.displayName).join(', ')}` : '';
    const times = when.cron
      ? `repeating; next runs ${when.upcoming.map(describeEt).join(', ')}${when.untilAt !== null ? ` (until ${describeEt(new Date(when.untilAt))})` : ''}`
      : `${describeEt(when.firstRun)} (${relativeTo(when.firstRun, now)})`;
    return `Task #${id} scheduled: ${times}. It posts in this channel${pings}.`;
  },
};

function formatTaskLine(task: ScheduledTask, now: Date): string {
  const next = new Date(task.nextRunAt);
  const parts = [
    `#${task.id}`,
    task.status === 'running' ? 'running now' : `${describeEt(next)} (${relativeTo(next, now)})`,
    ...(task.cron
      ? [`repeats: cron "${task.cron}"${task.untilAt !== null ? ` until ${describeEt(new Date(task.untilAt))}` : ''}`]
      : []),
    `set by ${currentName(task.requesterId, task.requesterName)}`,
    ...(task.pingIds.length > 0 ? [`pings ${task.pingIds.map((id) => currentName(id, `<@${id}>`)).join(', ')}`] : []),
    `"${quoteInstructions(task)}"`,
  ];
  return parts.join(' · ');
}

const listTasksTool: ToolDefinition = {
  name: 'list_tasks',
  description:
    "List the scheduled tasks waiting in this channel (id, next run in Eastern time, whether it repeats, who set it, instructions). Plain reminders aren't included: list_reminders has those, so call both when someone asks what's coming up.",
  parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
  handler: async (ctx: ToolHandlerContext) => {
    const now = new Date();
    const tasks = listOpenTasks(ctx.channelId);
    if (tasks.length === 0) return 'No scheduled tasks in this channel.';
    const lines = tasks.slice(0, MAX_LISTED).map((task) => formatTaskLine(task, now));
    const more = tasks.length > MAX_LISTED ? `\n…and ${tasks.length - MAX_LISTED} more.` : '';
    const off = config.tasks.enabled ? '' : ' Scheduled tasks are switched off right now, so none of them will run.';
    return `${tasks.length} scheduled task(s) in this channel (now ${describeEt(now)}).${off}\n${lines.join('\n')}${more}`;
  },
};

const cancelTaskTool: ToolDefinition = {
  name: 'cancel_task',
  description:
    'Cancel a scheduled task by id (list_tasks shows ids); a repeating one stops for good. Only the person who set it, someone it pings or the bot owner can. To change a task, cancel it and schedule a new one.',
  parameters: {
    type: 'object',
    properties: { id: { type: 'number', description: 'The task id, e.g. 12 for #12.' } },
    required: ['id'],
    additionalProperties: false,
  },
  handler: async (ctx: ToolHandlerContext, args: Record<string, unknown>) => {
    const id = typeof args.id === 'string' ? Number(args.id.trim().replace(/^#/, '')) : args.id;
    if (typeof id !== 'number' || !Number.isInteger(id) || id < 1) return 'Invalid task id.';
    const task = getTask(id);
    if (!task) return `There's no task #${id}.`;
    const actor = requesterOf(ctx.message);
    const allowed =
      task.requesterId === actor.userId ||
      task.pingIds.includes(actor.userId) ||
      (await isBotOwner(ctx.message.client, actor.userId));
    if (!allowed) {
      return `${actor.displayName} can't cancel task #${id}: only the person who set it (${currentName(task.requesterId, task.requesterName)}), someone it pings or the bot owner can.`;
    }
    if (!cancelTask(id, actor.userId)) {
      return `Task #${id} isn't waiting anymore (${task.status === 'cancelled' ? 'already cancelled' : 'it already ran'}).`;
    }
    logger.info(`tasks: #${id} cancelled by ${actor.userId}.`);
    return `Cancelled task #${id}${task.cron ? "; it won't run again" : ''}.`;
  },
};

export const taskTools: ToolDefinition[] = [scheduleTaskTool, listTasksTool, cancelTaskTool];
