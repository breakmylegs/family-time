import { activeBlocks, nextBedtime, type Schedule } from './schedule.js';
import { addDays, civilDate, clockLabel, zonedTime } from './time.js';

/** The four choices on the Allow, Block and Pause sheets. */
export const DURATIONS = ['30m', '1h', 'until-bedtime', 'until-tomorrow'] as const;
export type DurationChoice = (typeof DURATIONS)[number];

/** Tomorrow morning means 07:00, the end of a usual bedtime. */
const MORNING_MINUTES = 7 * 60;

export interface OverrideWindow {
  ok: true;
  /** Always after the moment it was chosen. */
  end: Date;
  /** Only "until tomorrow" runs through bedtime, and only because the parent picked it. */
  overridesBedtime: boolean;
}

/** A choice that means nothing now (ADR 0029): said in a sentence for the parent, never a time. */
export interface OverrideRefusal {
  ok: false;
  code: 'already_bedtime';
  message: string;
}

/** The first 07:00 after `now`: this morning before 07:00, tomorrow morning from 07:00 on (ADR 0029). */
export function nextMorning(now: Date, timeZone: string): Date {
  const today = civilDate(now, timeZone);
  const thisMorning = zonedTime(today.year, today.month, today.day, MORNING_MINUTES, timeZone);
  if (thisMorning.getTime() > now.getTime()) return thisMorning;
  const tomorrow = addDays(today, 1);
  return zonedTime(tomorrow.year, tomorrow.month, tomorrow.day, MORNING_MINUTES, timeZone);
}

/** The bed block in force now, if bedtime has started and not yet ended. */
export function bedtimeInForce(schedules: Schedule[], childId: string, now: Date, timeZone: string) {
  return activeBlocks(schedules, childId, now, timeZone).find((b) => b.type === 'bed');
}

/**
 * When an override chosen now ends, or why that choice means nothing now. Overrides always end:
 * there is no "forever", and every window ends after `now`.
 *
 * "Until bedtime" while bedtime is in force is refused: it would end the moment it began, or, read
 * as the next night's bedtime, last a whole day nobody asked for (ADR 0029). With no bedtime in the
 * next two days it falls back to the next morning. "Until tomorrow" is the next 07:00.
 */
export function overrideWindow(choice: DurationChoice, now: Date, schedules: Schedule[], childId: string, timeZone: string): OverrideWindow | OverrideRefusal {
  switch (choice) {
    case '30m':
      return { ok: true, end: new Date(now.getTime() + 30 * 60_000), overridesBedtime: false };
    case '1h':
      return { ok: true, end: new Date(now.getTime() + 60 * 60_000), overridesBedtime: false };
    case 'until-bedtime': {
      const bed = bedtimeInForce(schedules, childId, now, timeZone);
      if (bed) {
        return {
          ok: false,
          code: 'already_bedtime',
          message: `It's already bedtime, until ${clockLabel(bed.end, now, timeZone)}, so "until bedtime" would end straight away. Choose 30 minutes, 1 hour or Until tomorrow instead.`,
        };
      }
      // Not in bedtime, so the next bedtime is still to come: strictly after now.
      return { ok: true, end: nextBedtime(schedules, childId, new Date(now.getTime() + 1), timeZone) ?? nextMorning(now, timeZone), overridesBedtime: false };
    }
    case 'until-tomorrow':
      return { ok: true, end: nextMorning(now, timeZone), overridesBedtime: true };
  }
}
