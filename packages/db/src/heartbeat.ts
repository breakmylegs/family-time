import { eq } from 'drizzle-orm';
import { workerHeartbeat } from './schema.js';
import type { Db } from './types.js';

/** Three missed beats at the worker's 30 second interval. */
export const HEARTBEAT_STALE_AFTER_MS = 90_000;

export async function recordHeartbeat(db: Db, commit: string, at: Date): Promise<void> {
  await db
    .insert(workerHeartbeat)
    .values({ id: 1, beatAt: at, commit })
    .onConflictDoUpdate({ target: workerHeartbeat.id, set: { beatAt: at, commit } });
}

/**
 * The row for a seen-at time that may land before the first heartbeat (ADR 0031): on a fresh
 * database the worker's first reconcile and first beat start together, in either order. Made with
 * a beat from 1970, so readiness still says the heartbeat is stale until a real one is written.
 */
const NO_BEAT_YET = { id: 1, beatAt: new Date(0), commit: '' };

/** The worker reached the Besu node just now. */
export async function recordChainSeen(db: Db, at: Date): Promise<void> {
  await db
    .insert(workerHeartbeat)
    .values({ ...NO_BEAT_YET, chainSeenAt: at })
    .onConflictDoUpdate({ target: workerHeartbeat.id, set: { chainSeenAt: at } });
}

/** Two minutes: a few of the signer's five-second passes, with room for a node restart. */
export const CHAIN_STALE_AFTER_MS = 120_000;

/** The worker had an answer from AdGuard just now, any answer, "not set up yet" included. */
export async function recordAdguardSeen(db: Db, at: Date): Promise<void> {
  await db
    .insert(workerHeartbeat)
    .values({ ...NO_BEAT_YET, adguardSeenAt: at })
    .onConflictDoUpdate({ target: workerHeartbeat.id, set: { adguardSeenAt: at } });
}

/** Three minutes: the worker asks AdGuard every minute, with room for one slow run. */
export const ADGUARD_STALE_AFTER_MS = 180_000;

export async function readHeartbeat(db: Db): Promise<{ beatAt: Date; commit: string; chainSeenAt: Date | null; adguardSeenAt: Date | null } | undefined> {
  const rows = await db
    .select({ beatAt: workerHeartbeat.beatAt, commit: workerHeartbeat.commit, chainSeenAt: workerHeartbeat.chainSeenAt, adguardSeenAt: workerHeartbeat.adguardSeenAt })
    .from(workerHeartbeat)
    .where(eq(workerHeartbeat.id, 1));
  return rows[0];
}

/** A beat from the future (clock skew between containers) counts as fresh. */
export function heartbeatFresh(beatAt: Date | undefined, now: Date): boolean {
  if (!beatAt) return false;
  return now.getTime() - beatAt.getTime() <= HEARTBEAT_STALE_AFTER_MS;
}
