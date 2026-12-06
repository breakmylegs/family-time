// Regression (ADR 0029): fast-check's counterexample [new Date("2026-02-28T23:59:59.999Z"), "until-bedtime"]
// (and "allow" for the sheet), seed 959512600. A millisecond before midnight on Saturday 28 February
// 2026, inside the weekend bedtime (21:00 to Sunday 07:30), "until bedtime" must be refused, not
// ended at the next night's bedtime, and the Allow sheet must not offer it.
import { describe, expect, it } from 'vitest';
import { durationOptions, overrideWindow } from '../src/index.js';
import { CHILD, SCHEDULES, TZ } from './fixtures.js';

describe('regression: until bedtime a millisecond before midnight, in bedtime', () => {
  it('refuses until bedtime at 2026-02-28T23:59:59.999Z, and leaves it off the Allow sheet', () => {
    const now = new Date('2026-02-28T23:59:59.999Z');
    expect(overrideWindow('until-bedtime', now, SCHEDULES, CHILD, TZ)).toMatchObject({ ok: false, code: 'already_bedtime' });
    expect(durationOptions('allow', SCHEDULES, CHILD, now, TZ).map((o) => o.choice)).not.toContain('until-bedtime');
  });
});
