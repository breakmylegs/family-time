// Starting and stopping the practice family from Admin (ADR 0035). The app never starts containers
// itself (it faces the internet). Admin records a request; on the server, a timer runs
// `./scripts/ft.sh practice sync` every minute, which does what was asked and records how it went.
import { settings, type Db } from '@family-time/db';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

const REQUEST = 'practice_request';
const STATE = 'practice_state';

export const PracticeRequest = z.object({ action: z.enum(['start', 'stop']), hours: z.number().int().min(1).max(12).optional(), at: z.string() });
export type PracticeRequest = z.infer<typeof PracticeRequest>;

export const PracticeState = z.object({
  status: z.enum(['on', 'off', 'failed']),
  until: z.string().nullable().optional(),
  link: z.string().nullable().optional(),
  kioskUrl: z.string().nullable().optional(),
  problem: z.string().nullable().optional(),
  at: z.string(),
});
export type PracticeState = z.infer<typeof PracticeState>;

async function read(db: Db, householdId: string, key: string): Promise<unknown> {
  const [row] = await db.select().from(settings).where(and(eq(settings.householdId, householdId), eq(settings.key, key)));
  return row?.value;
}
async function write(db: Db, householdId: string, key: string, value: unknown, now: Date) {
  await db.insert(settings).values({ householdId, key, value, updatedAt: now }).onConflictDoUpdate({ target: [settings.householdId, settings.key], set: { value, updatedAt: now } });
}

export async function practiceView(db: Db, householdId: string) {
  const request = PracticeRequest.safeParse(await read(db, householdId, REQUEST));
  const state = PracticeState.safeParse(await read(db, householdId, STATE));
  return { request: request.success ? request.data : null, state: state.success ? state.data : null };
}

export async function requestPractice(db: Db, householdId: string, action: 'start' | 'stop', hours: number | undefined, now: Date) {
  await write(db, householdId, REQUEST, { action, ...(action === 'start' ? { hours: hours ?? 3 } : {}), at: now.toISOString() }, now);
}

/** For `practice sync`: what was asked, as one line ("start 3", "stop"), or nothing. */
export async function pendingPractice(db: Db, householdId: string): Promise<string> {
  const r = PracticeRequest.safeParse(await read(db, householdId, REQUEST));
  if (!r.success) return '';
  return r.data.action === 'start' ? `start ${r.data.hours ?? 3}` : 'stop';
}

/** For `practice sync`: how it went. The request it answered is cleared. */
export async function recordPractice(db: Db, householdId: string, state: Omit<PracticeState, 'at'>, now: Date) {
  const parsed = PracticeState.parse({ ...state, at: now.toISOString() });
  await write(db, householdId, STATE, parsed, now);
  await db.delete(settings).where(and(eq(settings.householdId, householdId), eq(settings.key, REQUEST)));
}
