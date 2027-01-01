import { describe, expect, it } from 'vitest';
import { checkCron, nextCronRun } from './cron';

// Friday 2026-09-25 14:00 EDT
const NOW = new Date('2026-09-25T18:00:00Z');

function upcoming(pattern: string, now = NOW): string[] {
  const checked = checkCron(pattern, now);
  return checked.ok ? checked.upcoming.map((d) => d.toISOString()) : [checked.error];
}

describe('checkCron', () => {
  it('reads patterns in Eastern time and previews the next runs', () => {
    expect(upcoming('0 9 * * 1-5')).toEqual([
      '2026-09-28T13:00:00.000Z',
      '2026-09-29T13:00:00.000Z',
      '2026-09-30T13:00:00.000Z',
    ]);
    expect(upcoming('0 12 * * MON#1')[0]).toBe('2026-10-05T16:00:00.000Z');
    expect(upcoming('  0   9 L * * ')[0]).toBe('2026-09-30T13:00:00.000Z');
  });

  it('keeps the wall-clock time across a DST change', () => {
    // EDT until 2026-11-01, EST after.
    expect(upcoming('0 9 * * *', new Date('2026-10-31T12:00:00Z'))).toEqual([
      '2026-10-31T13:00:00.000Z',
      '2026-11-01T14:00:00.000Z',
      '2026-11-02T14:00:00.000Z',
    ]);
  });

  it.each(['*/5 * * * *', '0,10 9 * * *', '0,59 8,20,21 * * *'])(
    'refuses runs closer than 15 minutes apart: %s',
    (pattern) => {
      expect(checkCron(pattern, NOW).ok).toBe(false);
    },
  );

  it('takes every 15 minutes', () => {
    expect(checkCron('*/15 * * * *', NOW).ok).toBe(true);
  });

  it.each(['', 'nonsense', '0 25 * * *', '0 0 9 * * *', '@reboot', '0 0 30 2 *'])('refuses %j', (pattern) => {
    const checked = checkCron(pattern, NOW);
    expect(checked.ok).toBe(false);
  });

  it('explains the format when it cannot read a pattern', () => {
    const checked = checkCron('every friday', NOW);
    expect(checked.ok ? '' : checked.error).toContain('five fields');
  });
});

describe('nextCronRun', () => {
  it('is strictly after the given time', () => {
    const at = new Date('2026-09-28T13:00:00Z');
    expect(nextCronRun('0 9 * * 1-5', at)?.toISOString()).toBe('2026-09-29T13:00:00.000Z');
  });
});
