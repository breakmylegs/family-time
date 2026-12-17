// A fresh, never set up AdGuard (ADR 0031): the worker must count it as answering, so the api's
// readiness passes on a first deploy, and must say it is not set up rather than "stopped". The fake
// answers install mode the way the real v0.107.79 does: a 302 to a relative install.html that
// redirects to itself. adguard-install.pg.test.ts runs the same against the real container.
import { AdGuard } from '@family-time/adguard-client';
import { FakeAdGuard } from '@family-time/adguard-client/fake';
import { ADGUARD_STALE_AFTER_MS, heartbeatFresh, readHeartbeat } from '@family-time/db';
import { testDb, type TestDb } from '@family-time/db/testing';
import { fromPglite, PgBoss } from 'pg-boss';
import { afterEach, describe, expect, it } from 'vitest';
import { adguardAnswered } from '../src/discover.js';
import { adguardProblem } from '../src/watch.js';
import { jsonLog, startWorker, type RunningWorker } from '../src/worker.js';

let handle: TestDb | undefined;
let worker: RunningWorker | undefined;
let fake: FakeAdGuard | undefined;
afterEach(async () => {
  await worker?.stop();
  await handle?.close();
  await fake?.stop();
  worker = handle = fake = undefined;
});

describe('a fresh AdGuard in its install mode', () => {
  it('counts as answering, so readiness passes on a first deploy, and is reported as not set up', async () => {
    fake = new FakeAdGuard({ configured: false });
    const adguard = new AdGuard({ baseUrl: await fake.start(), username: 'familytime', password: 'not-real', timeoutMs: 5_000 });
    expect(await adguardAnswered(adguard)).toBe(true);
    expect(await adguardProblem(adguard)).toBe("The blocking service isn't set up yet. Run ./scripts/ft.sh adguard-setup --yes on the server.");

    // A first deploy: an empty database, no heartbeat row yet, and the worker's first reconcile
    // and first beat starting together.
    handle = await testDb();
    worker = await startWorker({
      boss: new PgBoss({ db: fromPglite(handle.client), useListenNotify: true }),
      db: handle.db,
      commit: 'first',
      now: () => new Date(),
      log: jsonLog('worker', 'error', () => undefined),
      pollingIntervalSeconds: 0.5,
      adguard,
    });
    const end = Date.now() + 25_000;
    let beat = await readHeartbeat(handle.db);
    while (!(beat?.adguardSeenAt && heartbeatFresh(beat.beatAt, new Date())) && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 250));
      beat = await readHeartbeat(handle.db);
    }
    // What the api's /readyz asks of the worker and AdGuard.
    expect(beat?.commit).toBe('first');
    expect(heartbeatFresh(beat?.beatAt, new Date())).toBe(true);
    expect(Date.now() - beat!.adguardSeenAt!.getTime()).toBeLessThanOrEqual(ADGUARD_STALE_AFTER_MS);
  });
});
