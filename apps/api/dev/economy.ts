// The mock's economy for the demo family, and how the end-to-end tests put it back between tests.
// The seeding itself lives in src/practice/family.ts (ADR 0033); the reset is dev-only. Never part
// of the image.
import { allowances, challengeTicks, completions, familyChallenges, goals, grants, households, ledgerEntries, parentScreenTime, reductionPlans, requests, tasks, type Db } from '@family-time/db';
import { eq, inArray, notInArray, sql } from 'drizzle-orm';
import { seedDemoEconomy } from '../src/practice/family.js';

export async function seedEconomy(db: Db, family: Parameters<typeof seedDemoEconomy>[1], ids: { roblox: string; youtubeGrant: string }) {
  await seedDemoEconomy(db, family, ids);
  return snapshot(db);
}

/** What the demo starts with, so the end-to-end tests can put it back between tests. */
async function snapshot(db: Db) {
  const [seq] = await db.select({ max: sql<number>`coalesce(max(${ledgerEntries.seq}), 0)::int` }).from(ledgerEntries);
  return {
    maxSeq: Number(seq?.max ?? 0),
    tasks: await db.select().from(tasks),
    completions: await db.select().from(completions),
    requests: await db.select().from(requests),
    grants: (await db.select({ id: grants.id }).from(grants)).map((g) => g.id),
    allowances: await db.select().from(allowances),
    plans: await db.select().from(reductionPlans),
    goals: await db.select().from(goals),
    households: await db.select().from(households),
    screenTime: await db.select().from(parentScreenTime),
    challenges: await db.select().from(familyChallenges),
    ticks: await db.select().from(challengeTicks),
  };
}

export type EconomySnapshot = Awaited<ReturnType<typeof snapshot>>;

/**
 * Back to the snapshot. The ledger is append-only by a trigger; this dev-only reset switches the
 * trigger off for one statement on PGlite, which is the test database, never a real one.
 */
export async function resetEconomy(db: Db, client: { exec: (sql: string) => Promise<unknown> }, s: EconomySnapshot) {
  await client.exec(`alter table ledger_entries disable trigger ledger_entries_no_update_or_delete;
    delete from ledger_entries where seq > ${Number(s.maxSeq)};
    alter table ledger_entries enable trigger ledger_entries_no_update_or_delete;`);
  const keep = (rows: { id: string }[]) => rows.map((r) => r.id);
  await db.update(requests).set({ grantId: null });
  await db.delete(requests).where(notInArray(requests.id, keep(s.requests)));
  await db.delete(completions).where(notInArray(completions.id, keep(s.completions)));
  await db.delete(grants).where(notInArray(grants.id, s.grants));
  await db.delete(tasks).where(notInArray(tasks.id, keep(s.tasks)));
  for (const t of s.tasks) await db.update(tasks).set(t).where(eq(tasks.id, t.id));
  for (const c of s.completions) await db.update(completions).set(c).where(eq(completions.id, c.id));
  for (const r of s.requests) await db.update(requests).set(r).where(eq(requests.id, r.id));
  await db.update(grants).set({ status: 'active' }).where(inArray(grants.id, s.grants));
  for (const a of s.allowances) await db.update(allowances).set(a).where(eq(allowances.childId, a.childId));
  await db.delete(reductionPlans).where(notInArray(reductionPlans.childId, s.plans.map((p) => p.childId)));
  for (const p of s.plans) await db.update(reductionPlans).set(p).where(eq(reductionPlans.childId, p.childId));
  await db.delete(goals).where(notInArray(goals.id, keep(s.goals)));
  for (const g of s.goals) await db.update(goals).set(g).where(eq(goals.id, g.id));
  for (const h of s.households) await db.update(households).set(h).where(eq(households.id, h.id));
  await db.delete(challengeTicks).where(notInArray(challengeTicks.id, keep(s.ticks)));
  await db.delete(familyChallenges).where(notInArray(familyChallenges.id, keep(s.challenges)));
  for (const c of s.challenges) await db.update(familyChallenges).set(c).where(eq(familyChallenges.id, c.id));
  await db.delete(parentScreenTime);
  await db.insert(parentScreenTime).values(s.screenTime);
}
