// The same as adguard-install.test.ts, against the real thing (ADR 0031): real Postgres, and the
// test project's second throwaway AdGuard v0.107.79, which nothing ever sets up, so it is always in
// its install mode, as a freshly created bundled AdGuard is on a first deploy.
import { AdGuard, AdGuardNotSetUpError } from '@family-time/adguard-client';
import { ADGUARD_STALE_AFTER_MS, heartbeatFresh, migrationsFolder, readHeartbeat, schema, type Db } from '@family-time/db';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adguardAnswered } from '../src/discover.js';
import { adguardProblem } from '../src/watch.js';
import { jsonLog, startWorker } from '../src/worker.js';

const url = process.env.DATABASE_URL;
const fresh = process.env.ADGUARD_FRESH_URL;
// Only ever the test project's never-configured AdGuard: these tests must find it in install mode.
if (fresh && fresh !== 'http://adguard-fresh:3000') throw new Error(`ADGUARD_FRESH_URL must be the test project's http://adguard-fresh:3000, not ${fresh}.`);

describe.skipIf(!url || !fresh)('a real, fresh AdGuard in its install mode, on real Postgres', () => {
  // Its own database: an empty one, as on a first deploy, and apart from the other suites.
  const name = `worker_adguard_install_${process.pid}`;
  let admin: pg.Pool;
  let pool: pg.Pool;
  let db: Db;
  let dbUrl: string;
  const adguard = new AdGuard({ baseUrl: fresh ?? 'http://adguard-fresh:3000', username: 'familytime', password: 'not-real', timeoutMs: 5_000 });

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: url, max: 1 });
    await admin.query(`create database ${name}`);
    const u = new URL(url!);
    u.pathname = `/${name}`;
    dbUrl = u.toString();
    pool = new pg.Pool({ connectionString: dbUrl, max: 6 });
    db = drizzle(pool, { schema }) as unknown as Db;
    await migrate(drizzle(pool), { migrationsFolder });
    // A fresh container takes a moment to listen.
    for (let i = 0; i < 60; i++) {
      try {
        await fetch(new URL('/', fresh), { redirect: 'manual', signal: AbortSignal.timeout(2_000) });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 1_000));
      }
    }
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`drop database if exists ${name} with (force)`);
    await admin?.end();
  });

  it('answers /control/status with a redirect to its install page, which the client names', async () => {
    const res = await fetch(new URL('/control/status', fresh), { redirect: 'manual' });
    console.log(`adguard-fresh: GET /control/status answered ${res.status}, location ${res.headers.get('location')}`);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toMatch(/install\.html$/);
    await expect(adguard.status()).rejects.toBeInstanceOf(AdGuardNotSetUpError);
    expect((await adguard.installAddresses()).version).toBe('v0.107.79');
  });

  it('counts as answering, so readiness passes on a first deploy, and is reported as not set up', async () => {
    expect(await adguardAnswered(adguard)).toBe(true);
    expect(await adguardProblem(adguard)).toBe("The blocking service isn't set up yet. Run ./scripts/ft.sh adguard-setup --yes on the server.");
    const worker = await startWorker({
      boss: new PgBoss({ connectionString: dbUrl, useListenNotify: true }),
      db,
      commit: 'first',
      now: () => new Date(),
      log: jsonLog('worker', 'error'),
      pollingIntervalSeconds: 0.5,
      adguard,
    });
    try {
      const end = Date.now() + 25_000;
      let beat = await readHeartbeat(db);
      while (!(beat?.adguardSeenAt && heartbeatFresh(beat.beatAt, new Date())) && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 250));
        beat = await readHeartbeat(db);
      }
      // What the api's /readyz asks of the worker and AdGuard.
      expect(beat?.commit).toBe('first');
      expect(heartbeatFresh(beat?.beatAt, new Date())).toBe(true);
      expect(Date.now() - beat!.adguardSeenAt!.getTime()).toBeLessThanOrEqual(ADGUARD_STALE_AFTER_MS);
    } finally {
      await worker.stop();
    }
  }, 60_000);
});
