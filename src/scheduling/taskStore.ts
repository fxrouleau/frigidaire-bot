// Scheduled tasks: something the bot does later with a whole chat turn (look something up, write a post,
// check on something), once or on a repeating cron pattern. Reminders (reminderStore.ts) post a fixed text;
// a task holds instructions the bot carries out when they come due (taskRunner.ts).
//
// Like reminders they live in bot.db and run claim-first: one conditional UPDATE flips a due row from
// 'active' to 'running' before its turn starts, so nothing runs twice. A repeating task keeps one row, whose
// next_run_at moves on after each run.
import { getBotDb } from '../storage/botDb';
import { nextCronRun } from './cron';

/** active: waiting for next_run_at. done: ran (or repeated until its end). failed: given up on. */
export type TaskStatus = 'active' | 'running' | 'done' | 'failed' | 'cancelled';

export type ScheduledTask = {
  id: number;
  guildId: string | null;
  channelId: string;
  /** The member it runs for (main account id): tools act with their access, and they may cancel it. */
  requesterId: string;
  requesterName: string;
  /** Pinged when it posts (main account ids); empty for a post that pings nobody. */
  pingIds: string[];
  instructions: string;
  /** Five-field cron pattern in Eastern time; null for a task that runs once. */
  cron: string | null;
  /** A repeating task's last possible run (epoch ms). */
  untilAt: number | null;
  /** The occurrence it is waiting for, or running (epoch ms). */
  nextRunAt: number;
  status: TaskStatus;
  /** Tries at the current occurrence, the one under way included. */
  attempts: number;
  /** Occurrences in a row that failed for good. */
  failedRuns: number;
  /** How many runs in a row scheduled the next one themselves; 0 for a task a member asked for. */
  chain: number;
  sourceUrl: string | null;
  createdAt: number;
};

type TaskRow = {
  id: number;
  guild_id: string | null;
  channel_id: string;
  requester_id: string;
  requester_name: string;
  ping_ids: string;
  instructions: string;
  cron: string | null;
  until_at: number | null;
  next_run_at: number;
  status: TaskStatus;
  attempts: number;
  failed_runs: number;
  chain: number;
  source_url: string | null;
  created_at: number;
};

// AUTOINCREMENT: an id quoted in an old conversation never points at a newer task.
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS scheduled_tasks (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id        TEXT,
    channel_id      TEXT    NOT NULL,
    requester_id    TEXT    NOT NULL,
    requester_name  TEXT    NOT NULL,
    ping_ids        TEXT    NOT NULL,
    instructions    TEXT    NOT NULL,
    cron            TEXT,
    until_at        INTEGER,
    next_run_at     INTEGER NOT NULL,
    retry_at        INTEGER,
    status          TEXT    NOT NULL DEFAULT 'active',
    attempts        INTEGER NOT NULL DEFAULT 0,
    failed_runs     INTEGER NOT NULL DEFAULT 0,
    chain           INTEGER NOT NULL DEFAULT 0,
    source_url      TEXT,
    claimed_at      INTEGER,
    last_run_at     INTEGER,
    last_error      TEXT,
    cancelled_by    TEXT,
    created_at      INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_status_next ON scheduled_tasks(status, next_run_at);
  CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_channel ON scheduled_tasks(channel_id, status);
  CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_requester ON scheduled_tasks(requester_id, status);
`;

function db() {
  const botDb = getBotDb();
  botDb.ensureSchema('scheduled_tasks', SCHEMA);
  return botDb;
}

function toTask(row: TaskRow): ScheduledTask {
  let pingIds: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.ping_ids);
    if (Array.isArray(parsed)) pingIds = parsed.filter((v): v is string => typeof v === 'string');
  } catch {
    // A corrupt list degrades to a post that pings nobody.
  }
  return {
    id: row.id,
    guildId: row.guild_id,
    channelId: row.channel_id,
    requesterId: row.requester_id,
    requesterName: row.requester_name,
    pingIds,
    instructions: row.instructions,
    cron: row.cron,
    untilAt: row.until_at,
    nextRunAt: row.next_run_at,
    status: row.status,
    attempts: row.attempts,
    failedRuns: row.failed_runs,
    chain: row.chain,
    sourceUrl: row.source_url,
    createdAt: row.created_at,
  };
}

export type NewTask = Omit<ScheduledTask, 'id' | 'status' | 'attempts' | 'failedRuns'>;

export function insertTask(input: NewTask): number {
  const result = db()
    .stmt(
      `INSERT INTO scheduled_tasks (guild_id, channel_id, requester_id, requester_name, ping_ids, instructions, cron,
                                    until_at, next_run_at, chain, source_url, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.guildId,
      input.channelId,
      input.requesterId,
      input.requesterName,
      JSON.stringify(input.pingIds),
      input.instructions,
      input.cron,
      input.untilAt,
      input.nextRunAt,
      input.chain,
      input.sourceUrl,
      input.createdAt,
    );
  return Number(result.lastInsertRowid);
}

export function getTask(id: number): ScheduledTask | undefined {
  const row = db().stmt('SELECT * FROM scheduled_tasks WHERE id = ?').get(id) as TaskRow | undefined;
  return row ? toTask(row) : undefined;
}

/** A member's tasks that will still run, in any channel (the per-member cap counts these). */
export function countOpenTasks(requesterId: string): number {
  const row = db()
    .stmt("SELECT COUNT(*) AS n FROM scheduled_tasks WHERE requester_id = ? AND status IN ('active', 'running')")
    .get(requesterId) as { n: number };
  return row.n;
}

export function listOpenTasks(channelId: string): ScheduledTask[] {
  const rows = db()
    .stmt(
      "SELECT * FROM scheduled_tasks WHERE channel_id = ? AND status IN ('active', 'running') ORDER BY next_run_at, id",
    )
    .all(channelId) as TaskRow[];
  return rows.map(toTask);
}

/**
 * Cancels a task that would still run. One that is running right now finishes this run (it may be the run
 * itself cancelling it: a repeating check whose job is done), then never comes back. False when there was
 * nothing left to cancel.
 */
export function cancelTask(id: number, actorId: string): boolean {
  return (
    db()
      .stmt(
        "UPDATE scheduled_tasks SET status = 'cancelled', cancelled_by = ? WHERE id = ? AND status IN ('active', 'running')",
      )
      .run(actorId, id).changes === 1
  );
}

/** Tasks whose time (or retry time) has come, the longest waiting first. */
export function listDueTasks(now: number): ScheduledTask[] {
  const rows = db()
    .stmt(
      `SELECT * FROM scheduled_tasks
       WHERE status = 'active' AND next_run_at <= ? AND (retry_at IS NULL OR retry_at <= ?)
       ORDER BY next_run_at, id`,
    )
    .all(now, now) as TaskRow[];
  return rows.map(toTask);
}

/** Takes a due task for a run; undefined when something else already did, or it was cancelled meanwhile. */
export function claimTask(id: number, now: number): ScheduledTask | undefined {
  const changed = db()
    .stmt(
      "UPDATE scheduled_tasks SET status = 'running', attempts = attempts + 1, claimed_at = ? WHERE id = ? AND status = 'active'",
    )
    .run(now, id).changes;
  return changed === 1 ? getTask(id) : undefined;
}

/** When a repeating task runs next after `now`; undefined for a one-off, or once its end has passed. */
export function nextOccurrence(task: ScheduledTask, now: number): number | undefined {
  if (!task.cron) return undefined;
  const next = nextCronRun(task.cron, new Date(now))?.getTime();
  return next === undefined || (task.untilAt !== null && next > task.untilAt) ? undefined : next;
}

// The transitions below only apply to a row in the state they expect, so a task cancelled mid-run stays
// cancelled whatever its run comes to.

/** This occurrence is over: on to `next`, or finished when there is none. */
export function finishRun(
  id: number,
  result: { now: number; next: number | undefined; failedRuns: number; error?: string },
): void {
  db()
    .stmt(
      `UPDATE scheduled_tasks
       SET status = ?, next_run_at = COALESCE(?, next_run_at), retry_at = NULL, attempts = 0, failed_runs = ?,
           last_run_at = ?, last_error = ?
       WHERE id = ? AND status = 'running'`,
    )
    .run(
      result.next === undefined ? 'done' : 'active',
      result.next ?? null,
      result.failedRuns,
      result.now,
      result.error?.slice(0, 500) ?? null,
      id,
    );
}

/** Tries the same occurrence again, not before `retryAt`. */
export function retryRun(id: number, error: string, retryAt: number): void {
  db()
    .stmt(
      "UPDATE scheduled_tasks SET status = 'active', retry_at = ?, last_error = ? WHERE id = ? AND status = 'running'",
    )
    .run(retryAt, error.slice(0, 500), id);
}

/** Gives up on a task for good. False when it was cancelled meanwhile. */
export function failTask(id: number, error: string, now: number): boolean {
  return (
    db()
      .stmt(
        "UPDATE scheduled_tasks SET status = 'failed', last_run_at = ?, last_error = ? WHERE id = ? AND status = 'running'",
      )
      .run(now, error.slice(0, 500), id).changes === 1
  );
}

/** Moves a waiting repeating task past occurrences it missed, without running them. */
export function skipMissed(id: number, next: number | undefined): void {
  db()
    .stmt(
      `UPDATE scheduled_tasks SET status = ?, next_run_at = COALESCE(?, next_run_at), retry_at = NULL, attempts = 0
       WHERE id = ? AND status = 'active'`,
    )
    .run(next === undefined ? 'done' : 'active', next ?? null, id);
}

/** Puts back tasks claimed before `startedAt`: the process running them died mid-turn. Returns how many. */
export function releaseOrphanedRuns(startedAt: number): number {
  return db()
    .stmt("UPDATE scheduled_tasks SET status = 'active' WHERE status = 'running' AND claimed_at < ?")
    .run(startedAt).changes;
}

/** Deletes tasks that ended (done, failed, cancelled) and last came due more than `maxAgeMs` ago. */
export function pruneEndedTasks(now: number, maxAgeMs: number): number {
  return db()
    .stmt("DELETE FROM scheduled_tasks WHERE status IN ('done', 'failed', 'cancelled') AND next_run_at < ?")
    .run(now - maxAgeMs).changes;
}
