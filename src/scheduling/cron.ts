// Cron expressions for repeating tasks (src/scheduling/taskStore.ts). croner does the parsing and the
// calendar arithmetic, DST included; this wraps it with what the bot needs: five fields only (no seconds),
// Eastern time like every other schedule here, and a floor on how often something may repeat.
import { Cron } from 'croner';
import { ET_TIMEZONE } from './time';

/** The shortest gap between two runs of a repeating task: each run is a paid chat turn. */
export const MIN_REPEAT_MINUTES = 15;
// Consecutive runs checked against that floor. At one run per 15 minutes a day holds 96, so this covers every
// gap a daily pattern has, the one over midnight included.
const GAP_CHECK_RUNS = 100;

function parse(pattern: string): Cron {
  return new Cron(pattern, { timezone: ET_TIMEZONE, paused: true, mode: '5-part' });
}

export type CronCheck = { ok: true; pattern: string; upcoming: Date[] } | { ok: false; error: string };

/** Validates a pattern written by the model; `upcoming` holds its next few runs, soonest first. */
export function checkCron(raw: string, now: Date, previews = 3): CronCheck {
  const pattern = raw.trim().replace(/\s+/g, ' ');
  let upcoming: Date[];
  try {
    upcoming = parse(pattern).nextRuns(GAP_CHECK_RUNS, now);
  } catch (error) {
    const reason = error instanceof Error ? error.message.replace(/^CronPattern: /, '') : String(error);
    return {
      ok: false,
      error: `Couldn't read the cron pattern ${JSON.stringify(raw)}: ${reason} Use five fields, "minute hour day-of-month month day-of-week", in Eastern time, e.g. "0 9 * * 1-5" for weekdays at 9 AM.`,
    };
  }
  if (upcoming.length === 0) return { ok: false, error: `The cron pattern "${pattern}" never comes up.` };
  for (let i = 1; i < upcoming.length; i++) {
    const gapMinutes = (upcoming[i].getTime() - upcoming[i - 1].getTime()) / 60_000;
    if (gapMinutes < MIN_REPEAT_MINUTES) {
      return {
        ok: false,
        error: `"${pattern}" would run ${gapMinutes} minute(s) apart; a repeating task can run at most every ${MIN_REPEAT_MINUTES} minutes.`,
      };
    }
  }
  return { ok: true, pattern, upcoming: upcoming.slice(0, previews) };
}

/** The first time a stored pattern comes up after `after`; undefined when it never does again. */
export function nextCronRun(pattern: string, after: Date): Date | undefined {
  return parse(pattern).nextRun(after) ?? undefined;
}
