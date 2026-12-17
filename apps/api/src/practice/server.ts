// The practice server (ADR 0033): the real api and kiosk, with the mock's made-up family, for trying
// Family time on phones and tablets before the real family sees it. Started and stopped only by
// ./scripts/ft.sh practice, which makes its database fresh each time.
//
// Kept apart from the real family:
// - its own database (family_time_practice), and it refuses any other;
// - a fake AdGuard inside this process, so nothing reaches the real one;
// - the Postgres ledger, and only the stack's internal network, with no way out;
// - no AdGuard password, master key, push key or sign-in secret.
//
// Its clock starts at the mock's Monday, 18:32, and runs on in real time, so timed things end.
import { AdGuard } from '@family-time/adguard-client';
import { FakeAdGuard } from '@family-time/adguard-client/fake';
import { connectionConfig, households, migrationsFolder, recordHeartbeat, schema, type Db } from '@family-time/db';
import { postgresLedger } from '@family-time/ledger';
import { reconcile } from '@family-time/worker/reconcile';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { readBuildInfo } from '../build.js';
import { Changes } from '../events.js';
import { kioskAddresses } from '../kiosk/address.js';
import { buildKioskServer } from '../kiosk/server.js';
import { buildServer } from '../server.js';
import { MOCK_MOMENT, seedDemo, seedDemoEconomy, seedDemoIdeas } from './family.js';
import { practiceProblems, practiceRoutes } from './routes.js';

export const PRACTICE_FAMILY = 'The practice family';

const problems = practiceProblems(process.env);
if (problems.length) {
  for (const p of problems) console.error(`practice: ${p}`);
  process.exit(2);
}
const origin = process.env.PRACTICE_ORIGIN!;
const endsAt = new Date(process.env.PRACTICE_ENDS_AT!);
// Where its kiosk is published, and where people open it (ADR 0034).
const kioskAt = kioskAddresses(process.env.PRACTICE_KIOSK_URL, process.env.PRACTICE_KIOSK_PUBLIC_URL);
const kioskUrl = kioskAt.shown;

const pool = new pg.Pool({ ...connectionConfig(), max: 5 });
const db = drizzle(pool, { schema }) as unknown as Db;
await migrate(drizzle(pool), { migrationsFolder });

const startedAt = Date.now();
const from = Date.parse(MOCK_MOMENT);
const now = () => new Date(from + (Date.now() - startedAt));

const existing = await db.select({ name: households.name }).from(households);
if (existing.some((h) => h.name !== PRACTICE_FAMILY)) {
  console.error('practice: this database holds a family other than the practice one, so the practice server will not use it.');
  process.exit(2);
}
if (!existing.length) {
  const family = await seedDemo(db, origin, PRACTICE_FAMILY);
  await seedDemoEconomy(db, family, { roblox: family.roblox.id, youtubeGrant: family.youtubeGrant.id });
  await seedDemoIdeas(db, family.ollie.id);
}

// No worker here: keep the heartbeat fresh, and reconcile in-process against the fake AdGuard.
await recordHeartbeat(db, 'practice', now());
setInterval(() => void recordHeartbeat(db, 'practice', now()), 30_000).unref();
const changes = new Changes();
const fake = new FakeAdGuard();
const adguard = new AdGuard({ baseUrl: await fake.start(), username: fake.username, password: fake.password });
let running: Promise<void> | undefined;
const run = async () => {
  if (running) return running;
  running = (async () => {
    try {
      await reconcile({ db, adguard, now, log: () => undefined });
      const [h] = await db.select({ id: households.id }).from(households);
      if (h) changes.emit(h.id);
    } catch (err) {
      console.error(JSON.stringify({ level: 'error', service: 'practice', event: 'reconcile_failed', error: (err as Error).message }));
    }
  })().finally(() => (running = undefined));
  return running;
};
const notifyChange = async () => void run();
await run();
setInterval(() => void run(), 10_000).unref();

const here = dirname(fileURLToPath(import.meta.url));
const staticDir = join(here, '..', '..', '..', 'parent', 'dist');
const kioskDir = join(here, '..', '..', '..', 'kiosk', 'dist');
const ledger = postgresLedger(db);
const app = await buildServer({
  db,
  build: readBuildInfo(),
  now,
  changes,
  notifyChange,
  ledger,
  logLevel: process.env.LOG_LEVEL ?? 'info',
  trustedProxyHops: Number(process.env.TRUSTED_PROXY_HOPS ?? 1),
  ...(kioskUrl ? { kioskUrl } : {}),
  ...(existsSync(join(staticDir, 'index.html')) ? { staticDir } : {}),
});
practiceRoutes(app, { db, now, config: { keySha256: process.env.PRACTICE_KEY_SHA256!, endsAt, ...(kioskUrl ? { kioskUrl } : {}) } });

const kiosk = await buildKioskServer({
  db,
  ledger,
  now,
  changes,
  notifyChange,
  logLevel: process.env.LOG_LEVEL ?? 'info',
  ...(kioskAt.allowedHosts ? { allowedHosts: kioskAt.allowedHosts } : {}),
  ...(existsSync(join(kioskDir, 'index.html')) ? { staticDir: kioskDir } : {}),
});

const shutdown = async (why: string) => {
  app.log.info({ event: 'practice_stopping', why });
  await kiosk.close();
  await app.close();
  await fake.stop();
  await pool.end();
  process.exit(0);
};
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
// It stops itself, so a forgotten practice never runs for long.
setTimeout(() => void shutdown('time is up'), Math.max(0, endsAt.getTime() - Date.now())).unref();

await app.listen({ host: '0.0.0.0', port: 3000 });
await kiosk.listen({ host: '0.0.0.0', port: 3001 });
app.log.info({ event: 'practice_started', clock: now().toISOString(), endsAt: endsAt.toISOString() });
