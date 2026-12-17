// When each Allow, Block and Pause choice ends, at the instants where the answer changes: the
// start and end of bedtime and wind-down, midnight, 07:00, and the days the clocks change (ADR 0029).
// Example schedules from fixtures.ts: school nights wind down 19:30 to 20:30 and sleep 20:30 to
// 07:00; weekends wind down 20:00 to 21:00 and sleep 21:00 to 07:30.
import { describe, expect, it } from 'vitest';
import { durationOptions, overrideWindow, type DurationChoice } from '../src/index.js';
import { at, CHILD, SCHEDULES, TZ } from './fixtures.js';

const ms = (d: Date, delta: number) => new Date(d.getTime() + delta);
const window = (choice: DurationChoice, now: Date) => overrideWindow(choice, now, SCHEDULES, CHILD, TZ);
const ends = (choice: DurationChoice, now: Date) => {
  const w = window(choice, now);
  if (!w.ok) throw new Error(`${choice} at ${now.toISOString()} was refused: ${w.message}`);
  return w.end;
};

describe('until bedtime, once bedtime has started', () => {
  it('is refused at the very first moment of bedtime, never ended at the moment it is chosen', () => {
    // The deploy gate's counterexample: Monday 20 July 2026, 20:30 BST, exactly bedtime.
    const now = new Date('2026-07-20T19:30:00.000Z');
    const w = window('until-bedtime', now);
    expect(w).toMatchObject({ ok: false, code: 'already_bedtime' });
  });

  it('says so in a sentence, naming when bedtime ends and what to choose instead', () => {
    expect(window('until-bedtime', at('2026-07-20 20:30'))).toEqual({
      ok: false,
      code: 'already_bedtime',
      message: `It's already bedtime, until Tue 07:00, so "until bedtime" would end straight away. Choose 30 minutes, 1 hour or Until tomorrow instead.`,
    });
    // After midnight bedtime ends today, so the time has no day.
    expect(window('until-bedtime', at('2026-07-21 00:00'))).toMatchObject({ ok: false, message: expect.stringContaining('until 07:00,') });
  });

  it('is refused all through bedtime, and offered again the moment it ends', () => {
    const bed = at('2026-07-20 20:30');
    expect(ends('until-bedtime', ms(bed, -1))).toEqual(bed);
    for (const t of [bed, ms(bed, 1), at('2026-07-20 23:59'), at('2026-07-21 00:00'), at('2026-07-21 03:00'), ms(at('2026-07-21 07:00'), -1)]) {
      expect(window('until-bedtime', t)).toMatchObject({ ok: false, code: 'already_bedtime' });
    }
    // 07:00 is the first moment after bedtime: the next bedtime is tonight's.
    expect(ends('until-bedtime', at('2026-07-21 07:00'))).toEqual(at('2026-07-21 20:30'));
  });

  it('runs to bedtime from the start of wind-down', () => {
    expect(ends('until-bedtime', at('2026-07-20 19:30'))).toEqual(at('2026-07-20 20:30'));
  });

  it('follows the weekend bedtime', () => {
    // Saturday night is a weekend one (21:00 to 07:30), so Sunday 07:15 is still bedtime.
    expect(window('until-bedtime', at('2026-07-26 07:15'))).toMatchObject({ ok: false });
    expect(ends('until-bedtime', at('2026-07-26 07:30'))).toEqual(at('2026-07-26 21:00'));
    // Friday night is a school night (20:30 to 07:00), so Saturday 07:15 is not.
    expect(ends('until-bedtime', at('2026-07-25 07:15'))).toEqual(at('2026-07-25 21:00'));
  });
});

describe('until tomorrow means the next 07:00', () => {
  it('is this morning between midnight and 07:00', () => {
    expect(ends('until-tomorrow', at('2026-07-21 00:00'))).toEqual(at('2026-07-21 07:00'));
    expect(ends('until-tomorrow', at('2026-07-21 01:00'))).toEqual(at('2026-07-21 07:00'));
    expect(ends('until-tomorrow', ms(at('2026-07-21 07:00'), -1))).toEqual(at('2026-07-21 07:00'));
  });

  it('is tomorrow morning from 07:00 exactly', () => {
    expect(ends('until-tomorrow', at('2026-07-21 07:00'))).toEqual(at('2026-07-22 07:00'));
    expect(ends('until-tomorrow', at('2026-07-20 20:30'))).toEqual(at('2026-07-21 07:00'));
    expect(ends('until-tomorrow', ms(at('2026-07-21 00:00'), -1))).toEqual(at('2026-07-21 07:00'));
  });

  it('always runs through bedtime, because the parent chose it', () => {
    expect(window('until-tomorrow', at('2026-07-21 01:00'))).toMatchObject({ ok: true, overridesBedtime: true });
  });
});

describe('the days the clocks change', () => {
  it('spring forward (Sunday 29 March 2026, 01:00 GMT becomes 02:00 BST)', () => {
    const jump = new Date('2026-03-29T01:00:00.000Z');
    // Bedtime (Saturday 21:00 to Sunday 07:30 BST) is in force on both sides of the jump.
    for (const t of [ms(jump, -1), jump, ms(jump, 1)]) {
      expect(window('until-bedtime', t)).toMatchObject({ ok: false });
      // This morning at 07:00 BST, which is 06:00 UTC.
      expect(ends('until-tomorrow', t).toISOString()).toBe('2026-03-29T06:00:00.000Z');
    }
    // Saturday 21:00 GMT, before the jump: until tomorrow is Sunday 07:00 BST, nine real hours on.
    expect(ends('until-tomorrow', at('2026-03-28 21:00')).toISOString()).toBe('2026-03-29T06:00:00.000Z');
    expect(ends('until-bedtime', at('2026-03-29 20:59'))).toEqual(at('2026-03-29 21:00'));
  });

  it('fall back (Sunday 25 October 2026, 02:00 BST becomes 01:00 GMT, so 01:00 to 02:00 happens twice)', () => {
    const first = new Date('2026-10-25T00:30:00.000Z'); // 01:30 BST
    const second = new Date('2026-10-25T01:30:00.000Z'); // 01:30 GMT, an hour later
    const back = new Date('2026-10-25T01:00:00.000Z');
    for (const t of [first, ms(back, -1), back, ms(back, 1), second]) {
      expect(window('until-bedtime', t)).toMatchObject({ ok: false });
      // This morning at 07:00 GMT.
      expect(ends('until-tomorrow', t).toISOString()).toBe('2026-10-25T07:00:00.000Z');
    }
    expect(ends('until-bedtime', at('2026-10-25 20:59'))).toEqual(at('2026-10-25 21:00'));
  });
});

describe('the notes on the Allow sheet, at their edges', () => {
  const notes = (local: string, delta = 0) =>
    Object.fromEntries(durationOptions('allow', SCHEDULES, CHILD, ms(at(local), delta), TZ).map((o) => [o.choice, o.note ?? null]));

  it('warn about a wind-down still to come', () => {
    expect(notes('2026-07-20 18:59')).toEqual({ '30m': null, '1h': 'Runs into wind-down', 'until-bedtime': 'Runs through wind-down', 'until-tomorrow': 'Runs through bedtime' });
  });

  it('say nothing when a choice ends exactly as wind-down starts, and warn a millisecond later', () => {
    expect(notes('2026-07-20 19:00')['30m']).toBeNull();
    expect(notes('2026-07-20 19:00', 1)['30m']).toBe('Runs into wind-down');
  });

  it('look ahead only: once wind-down has started, the headline already says so', () => {
    expect(notes('2026-07-20 19:30')).toEqual({ '30m': null, '1h': null, 'until-bedtime': null, 'until-tomorrow': 'Runs through bedtime' });
  });

  it('leave Until bedtime off every sheet while bedtime is in force, and offer it again at 07:00', () => {
    const choices = (kind: 'allow' | 'block' | 'pause', now: Date) => durationOptions(kind, SCHEDULES, CHILD, now, TZ).map((o) => o.choice);
    for (const now of [at('2026-07-20 20:30'), at('2026-07-21 00:00'), ms(at('2026-07-21 07:00'), -1)]) {
      expect(choices('allow', now)).toEqual(['30m', '1h', 'until-tomorrow']);
      expect(choices('block', now)).toEqual(['30m', '1h', 'until-tomorrow']);
      expect(choices('pause', now)).toEqual(['30m', '1h']);
    }
    expect(choices('pause', at('2026-07-21 07:00'))).toEqual(['30m', '1h', 'until-bedtime']);
    expect(choices('allow', ms(at('2026-07-20 20:30'), -1))).toEqual(['30m', '1h', 'until-bedtime', 'until-tomorrow']);
  });
});
