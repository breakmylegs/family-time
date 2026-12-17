// The owner's Admin settings (ADR 0035): sections, checks, where a value comes from, the audit log,
// and the settings that apply at once.
import { auditEvents, publishSealKey, sealKeyFrom, settings, unseal } from '@family-time/db';
import { AdminSettingsView, KioskPairing } from '@family-time/schemas';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { pendingPractice, recordPractice } from '../src/admin/practice.js';
import { adminValue, deploySettings, importAdminSettings, setAdminValue, SETTINGS } from '../src/admin/registry.js';
import { buildKioskServer } from '../src/kiosk/server.js';
import { postgresLedger } from '@family-time/ledger';
import { seedHousehold, seedPerson, signedIn } from './accounts.js';
import { harness, type Harness } from './helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function setUp(options: Parameters<typeof harness>[0] = {}) {
  h = await harness(options);
  const householdId = await seedHousehold(h.handle.db);
  const owner = await signedIn(h.handle.db, await seedPerson(h.handle.db, householdId, 'owner'));
  const parent = await signedIn(h.handle.db, await seedPerson(h.handle.db, householdId, 'parent'));
  return { h, householdId, owner, parent };
}

const put = (app: Harness['app'], headers: Record<string, string>, key: string, value: unknown) =>
  app.inject({ method: 'PUT', url: `/api/admin/settings/${key}`, headers: { ...headers, 'content-type': 'application/json' }, payload: { value } });

describe('Admin settings', () => {
  it('lists sections with their settings, values and where each comes from, for the owner only', async () => {
    const { h, owner, parent } = await setUp({ env: { LOG_LEVEL: 'warn' } });
    const res = await h.app.inject({ method: 'GET', url: '/api/admin/settings', headers: owner });
    expect(res.statusCode).toBe(200);
    const view = AdminSettingsView.parse(res.json());
    expect(view.sections.map((s) => s.id)).toEqual(['system', 'network', 'blocking', 'ledger', 'ai', 'backups', 'practice', 'kiosks']);
    const all = view.sections.flatMap((s) => s.settings);
    // From the server's old setting until set here; otherwise the default.
    expect(all.find((s) => s.key === 'log_level')).toMatchObject({ value: 'warn', source: 'server', applies: 'now' });
    expect(all.find((s) => s.key === 'trusted_proxy_hops')).toMatchObject({ value: 1, source: 'default', applies: 'next-update' });
    expect(all.find((s) => s.key === 'kiosk_public_url')).toMatchObject({ value: null, source: 'default' });
    expect((await h.app.inject({ method: 'GET', url: '/api/admin/settings', headers: parent })).statusCode).toBe(403);
  });

  it('checks a value before saving it, and says what is wrong in words', async () => {
    const { h, owner, householdId } = await setUp();
    for (const [key, value, words] of [
      ['kiosk_public_url', 'https://192.0.2.21:8180', /Start with http:\/\//],
      ['kiosk_public_url', 'http://192.0.2.21:8180/kiosk', /nothing after the port number/],
      ['kiosk_public_url', 42, /an address like http:\/\/192\.0\.2\.21:8180/],
      ['trusted_proxy_hops', 9, /whole number from 1 to 5/],
      ['trusted_proxy_hops', 0, /whole number from 1 to 5/],
      ['trusted_proxy_hops', 1.5, /whole number from 1 to 5/],
      ['trusted_proxy_hops', 'two', /whole number from 1 to 5/],
      ['log_level', 'loud', /Pick one of the choices/],
    ] as const) {
      const res = await put(h.app, owner, key, value);
      expect(res.statusCode).toBe(400);
      expect(res.json().detail).toMatch(words);
    }
    expect((await put(h.app, owner, 'no_such_thing', 1)).statusCode).toBe(404);
    expect(await h.handle.db.select().from(settings).where(eq(settings.householdId, householdId))).toHaveLength(1); // only the origin
    // A trailing / is what people paste: accepted, and saved without it.
    expect((await put(h.app, owner, 'kiosk_public_url', ' http://192.0.2.21:8180/ ')).json()).toMatchObject({ value: 'http://192.0.2.21:8180' });
  });

  it('says whether clearing a setting goes back to the installation value or the default', async () => {
    const { h, owner } = await setUp({ env: { LOG_LEVEL: 'warn' } });
    const all = AdminSettingsView.parse((await h.app.inject({ method: 'GET', url: '/api/admin/settings', headers: owner })).json()).sections.flatMap((s) => s.settings);
    expect(all.find((s) => s.key === 'log_level')?.hasServerValue).toBe(true);
    expect(all.find((s) => s.key === 'trusted_proxy_hops')?.hasServerValue).toBe(false);
  });

  it('saves, audits and reports a change; clearing it goes back to the server or the default', async () => {
    const changed: [string, unknown][] = [];
    const { h, owner, householdId } = await setUp({ env: { LOG_LEVEL: 'warn' }, onAdminChange: (k, v) => changed.push([k, v]) });
    const res = await put(h.app, owner, 'log_level', 'debug');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ value: 'debug', source: 'admin', applies: 'now' });
    expect(changed).toEqual([['log_level', 'debug']]);
    const [row] = await h.handle.db.select().from(auditEvents).where(eq(auditEvents.action, 'admin.setting'));
    expect(row).toMatchObject({ targetId: 'log_level', before: { value: 'warn' }, after: { value: 'debug' } });

    // Applies at the next update: saved, but nothing is told now.
    expect((await put(h.app, owner, 'trusted_proxy_hops', '2')).json()).toMatchObject({ value: 2, applies: 'next-update' });
    expect(changed).toHaveLength(1);

    const cleared = await put(h.app, owner, 'log_level', null);
    expect(cleared.json()).toMatchObject({ value: 'warn', source: 'server' });
    expect(changed).toEqual([['log_level', 'debug'], ['log_level', 'warn']]);
    expect(await adminValue(h.handle.db, householdId, 'log_level', {})).toMatchObject({ value: 'info', source: 'default' });
  });

  it('ignores a stored value that fails its check, however it got there', async () => {
    const { h, householdId } = await setUp({ env: { TRUSTED_PROXY_HOPS: '2' } });
    for (const bad of ['Infinity', 0, 99, 'abc']) {
      await h.handle.db.insert(settings).values({ householdId, key: 'admin.trusted_proxy_hops', value: bad }).onConflictDoUpdate({ target: [settings.householdId, settings.key], set: { value: bad } });
      expect(await adminValue(h.handle.db, householdId, 'trusted_proxy_hops', { TRUSTED_PROXY_HOPS: '2' })).toMatchObject({ value: 2, source: 'server' });
      expect(await adminValue(h.handle.db, householdId, 'trusted_proxy_hops', {})).toMatchObject({ value: 1, source: 'default' });
    }
    // The environment's own value is checked too.
    expect(await adminValue(h.handle.db, householdId, 'log_level', { LOG_LEVEL: 'trace' })).toMatchObject({ value: 'info', source: 'default' });
    await h.handle.db.insert(settings).values({ householdId, key: 'admin.kiosk_public_url', value: 'http://192.0.2.21:8180/../x' });
    expect(await adminValue(h.handle.db, householdId, 'kiosk_public_url', {})).toMatchObject({ value: null, source: 'default' });
  });

  it('never shows, returns or audits the value of a secret, only whether one is set', async () => {
    SETTINGS.push({ key: 'test_secret', section: 'sign-in', label: 'A secret', help: 'For the test.', input: 'text', applies: 'next-update', schema: z.string().min(4), fallback: null, secret: true, fromServer: () => 'from-env' });
    try {
      const { h, owner } = await setUp();
      // The worker has started once, and published its key.
      await publishSealKey(h.handle.db, sealKeyFrom(`0x${'1'.repeat(64)}`).publicKey);
      const view = async () => AdminSettingsView.parse((await h.app.inject({ method: 'GET', url: '/api/admin/settings', headers: owner })).json()).sections.flatMap((s) => s.settings).find((s) => s.key === 'test_secret')!;
      // Never from the environment.
      expect(await view()).toMatchObject({ secret: true, isSet: false, value: null, hasServerValue: false });
      const res = await put(h.app, owner, 'test_secret', 'not-real-value');
      expect(res.statusCode).toBe(200);
      expect(res.json().value).toBeNull();
      expect(res.body).not.toContain('not-real-value');
      expect(await view()).toMatchObject({ isSet: true, value: null });
      const [row] = await h.handle.db.select().from(auditEvents).where(eq(auditEvents.targetId, 'test_secret'));
      expect(row).toMatchObject({ before: { set: false }, after: { set: true } });
      expect(JSON.stringify(row)).not.toContain('not-real-value');
    } finally {
      SETTINGS.splice(SETTINGS.findIndex((s) => s.key === 'test_secret'), 1);
    }
  });

  it("seals AdGuard's password for the worker, which alone can open it, and tells the scripts only that it is set", async () => {
    const { h, owner, householdId } = await setUp();
    // Before the worker has started, there is nothing to seal with: refused, nothing stored.
    const early = await put(h.app, owner, 'adguard_password', 'not-real-adguard-pw');
    expect(early.statusCode).toBe(400);
    expect(early.json().detail).toMatch(/worker hasn't started yet/);
    const worker = sealKeyFrom(`0x${'1'.repeat(64)}`);
    await publishSealKey(h.handle.db, worker.publicKey);
    expect((await put(h.app, owner, 'adguard_password', 'short')).json().detail).toMatch(/at least 8/);
    const res = await put(h.app, owner, 'adguard_password', 'not-real-adguard-pw');
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('not-real-adguard-pw');
    const [row] = await h.handle.db.select().from(settings).where(eq(settings.key, 'admin.adguard_password'));
    expect(JSON.stringify(row)).not.toContain('not-real-adguard-pw');
    // Only the worker's key opens it.
    expect(unseal(row!.value as string, worker.privateKey)).toBe('not-real-adguard-pw');
    expect(await deploySettings(h.handle.db, householdId)).toEqual(['ADGUARD_PASSWORD_IN_ADMIN=1']);
    const audit = await h.handle.db.select().from(auditEvents).where(eq(auditEvents.targetId, 'adguard_password'));
    expect(JSON.stringify(audit)).not.toContain('not-real-adguard-pw');
  });

  it('refuses a parent, and a change without the CSRF token', async () => {
    const { h, owner, parent } = await setUp();
    expect((await put(h.app, parent, 'log_level', 'debug')).statusCode).toBe(403);
    const { 'x-csrf-token': _, ...noCsrf } = owner;
    expect((await put(h.app, noCsrf, 'log_level', 'debug')).statusCode).toBe(403);
  });
});

describe('what update.sh, ft.sh and Docker need (deploy-settings)', () => {
  it('prints only what was set in Admin, each by its deployment name, never from the environment', async () => {
    const { h, householdId } = await setUp({ env: { ADGUARD_MODE: 'external', ADGUARD_URL: 'http://192.0.2.53:3000', ADGUARD_USER: 'familytime' } });
    const db = h.handle.db;
    expect(await deploySettings(db, householdId)).toEqual([]);
    const now = new Date();
    for (const [key, value] of [
      ['lan_ip', '198.51.100.7'],
      ['kiosk_port', '8180'],
      ['adguard_mode', 'external'],
      ['adguard_url', 'https://192.0.2.53/'],
      ['adguard_user', 'family-time'],
      ['adguard_ca', '1'],
      ['practice_origin', 'https://practice.example.com'],
      ['practice_kiosk_public_url', 'http://192.0.2.21:8181'],
      ['log_level', 'debug'],
    ] as const) {
      expect(await setAdminValue(db, householdId, key, value, now)).toMatchObject({ ok: true });
    }
    expect(await deploySettings(db, householdId)).toEqual([
      'LAN_IP=198.51.100.7',
      'KIOSK_HOST_PORT=8180',
      'ADGUARD_MODE=external',
      'ADGUARD_URL=https://192.0.2.53',
      'ADGUARD_USER=family-time',
      'ADGUARD_CA=1',
      'PRACTICE_ORIGIN=https://practice.example.com',
      'PRACTICE_KIOSK_PUBLIC_URL=http://192.0.2.21:8181',
    ]);
  });

  it("moves the server's old settings files into Admin, never over what the owner set there", async () => {
    const { h, householdId } = await setUp();
    const now = new Date();
    await setAdminValue(h.handle.db, householdId, 'adguard_url', 'https://192.0.2.99', now);
    const filled = await importAdminSettings(
      h.handle.db,
      householdId,
      [
        'LAN_IP=198.51.100.7',
        'KIOSK_PUBLIC_URL=http://192.0.2.21:8180',
        'ADGUARD_MODE=external',
        'ADGUARD_URL=http://192.0.2.53:3000/',
        'ADGUARD_USER=family@time',
        'ADGUARD_CA=0',
        'LEDGER_ADAPTER=postgres',
        'COMPOSE_PROFILES=ledger-besu,ai-local',
        'BACKUP_REPO=/var/backups/family-time/data',
        'KIOSK_HOST_PORT=80',
        '# a comment',
        'NOT_A_SETTING=1',
      ],
      now,
    );
    // The owner's AdGuard address stays; a port Admin would refuse is not moved, so its file stays.
    expect(filled.sort()).toEqual(['adguard_ca', 'adguard_mode', 'adguard_user', 'backup_repo', 'kiosk_public_url', 'lan_ip', 'ledger_adapter', 'local_ai'].sort());
    expect((await adminValue(h.handle.db, householdId, 'adguard_url', {})).value).toBe('https://192.0.2.99');
    expect((await adminValue(h.handle.db, householdId, 'local_ai', {})).value).toBe('1');
    expect(await deploySettings(h.handle.db, householdId)).not.toContain('KIOSK_HOST_PORT=80');
  });

  it('gives where backups go, and refuses anything backup.sh would not take', async () => {
    const { h, householdId } = await setUp();
    const now = new Date();
    expect(await setAdminValue(h.handle.db, householdId, 'backup_repo', '/mnt/backup/family-time/data', now)).toMatchObject({ ok: true });
    expect(await setAdminValue(h.handle.db, householdId, 'backup_keys_repo', 'sftp:backup.example:/family-time/keys', now)).toMatchObject({ ok: true });
    for (const bad of ['/mnt/my backups', '/x;touch /tmp/pwned', '$(id)']) {
      expect(await setAdminValue(h.handle.db, householdId, 'backup_repo', bad, now)).toMatchObject({ ok: false });
    }
    expect(await deploySettings(h.handle.db, householdId)).toEqual(['BACKUP_REPO=/mnt/backup/family-time/data', 'BACKUP_KEYS_REPO=sftp:backup.example:/family-time/keys']);
  });

  it('gives the ledger and whether Besu runs together, and local AI as its profile', async () => {
    const { h, householdId } = await setUp();
    const now = new Date();
    await setAdminValue(h.handle.db, householdId, 'ledger_adapter', 'besu', now);
    await setAdminValue(h.handle.db, householdId, 'local_ai', '0', now);
    expect(await deploySettings(h.handle.db, householdId)).toEqual(['LEDGER_ADAPTER=besu', 'FT_PROFILE_BESU=1', 'FT_PROFILE_AI=0']);
    await setAdminValue(h.handle.db, householdId, 'ledger_adapter', 'postgres', now);
    expect(await deploySettings(h.handle.db, householdId)).toEqual(['LEDGER_ADAPTER=postgres', 'FT_PROFILE_BESU=0', 'FT_PROFILE_AI=0']);
    expect(await setAdminValue(h.handle.db, householdId, 'ledger_adapter', 'chain', now)).toMatchObject({ ok: false });
  });

  it('checks each before saving, so nothing reaches the scripts that is not in its shape', async () => {
    const { h, householdId } = await setUp();
    const now = new Date();
    for (const [key, value] of [
      ['lan_ip', '192.0.2.300'],
      ['lan_ip', '192.0.2.1; rm -rf /'],
      ['kiosk_port', 80],
      ['adguard_mode', 'both'],
      ['adguard_url', 'ftp://192.0.2.53'],
      ['adguard_user', 'family time'],
      ['adguard_ca', 'yes'],
      ['practice_origin', 'http://practice.example.com'],
      ['practice_origin', 'https://practice.example.com/$(id)'],
    ] as const) {
      expect(await setAdminValue(h.handle.db, householdId, key, value, now)).toMatchObject({ ok: false });
    }
    expect(await deploySettings(h.handle.db, householdId)).toEqual([]);
  });
});

describe('starting and stopping the practice family from Admin', () => {
  it('records what the owner asks, for the server timer, which answers and clears it', async () => {
    const { h, owner, parent, householdId } = await setUp();
    const ask = (headers: Record<string, string>, payload: Record<string, unknown>) => h.app.inject({ method: 'POST', url: '/api/admin/practice', headers: { ...headers, 'content-type': 'application/json' }, payload });
    expect((await ask(parent, { action: 'start', hours: 2 })).statusCode).toBe(403);
    expect((await ask(owner, { action: 'start', hours: 13 })).statusCode).toBe(400);
    expect((await ask(owner, { action: 'reboot' })).statusCode).toBe(400);
    const res = await ask(owner, { action: 'start', hours: 2 });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ request: { action: 'start', hours: 2 }, state: null });
    // What `practice sync` reads.
    expect(await pendingPractice(h.handle.db, householdId)).toBe('start 2');
    // And how it answers.
    await recordPractice(h.handle.db, householdId, { status: 'on', until: '2026-10-26T20:32:00Z', link: 'https://practice.example/practice/enter?key=abc', kioskUrl: 'http://192.0.2.21:8181' }, new Date());
    expect(await pendingPractice(h.handle.db, householdId)).toBe('');
    const view = (await h.app.inject({ method: 'GET', url: '/api/admin/practice', headers: owner })).json();
    expect(view).toMatchObject({ request: null, state: { status: 'on', link: 'https://practice.example/practice/enter?key=abc', kioskUrl: 'http://192.0.2.21:8181' } });
    expect((await h.app.inject({ method: 'GET', url: '/api/admin/practice', headers: parent })).statusCode).toBe(403);
    await ask(owner, { action: 'stop' });
    expect(await pendingPractice(h.handle.db, householdId)).toBe('stop');
    const [row] = await h.handle.db.select().from(auditEvents).where(eq(auditEvents.action, 'practice.asked_start'));
    expect(row).toMatchObject({ after: { hours: 2 } });
  });
});

describe('the kiosk address tablets open', () => {
  it('is shown with a pairing code once set, instead of where the kiosk is published', async () => {
    const { h, owner } = await setUp({ kioskUrl: 'http://198.51.100.7:8180' });
    const pair = async () => KioskPairing.parse((await h.app.inject({ method: 'POST', url: '/api/kiosks/pairing', headers: { ...owner, 'content-type': 'application/json' }, payload: { label: 'Tablet' } })).json());
    expect((await pair()).kioskUrl).toBe('http://198.51.100.7:8180');
    expect((await put(h.app, owner, 'kiosk_public_url', 'http://192.0.2.21:8180')).statusCode).toBe(200);
    expect((await pair()).kioskUrl).toBe('http://192.0.2.21:8180');
  });

  it('is a Host the kiosk answers to, as soon as it is set', async () => {
    const { h, owner, householdId } = await setUp();
    let open: string[] = [];
    const kiosk = await buildKioskServer({ db: h.handle.db, ledger: postgresLedger(h.handle.db), allowedHosts: ['198.51.100.7:8180'], extraHosts: async () => open });
    try {
      const get = (host: string) => kiosk.inject({ method: 'GET', url: '/api/me', headers: { host } });
      expect((await get('192.0.2.21:8180')).statusCode).toBe(421);
      expect((await put(h.app, owner, 'kiosk_public_url', 'http://192.0.2.21:8180')).statusCode).toBe(200);
      const v = (await adminValue(h.handle.db, householdId, 'kiosk_public_url')).value as string;
      open = [new URL(v).host];
      // A new server reads it at once; this one within 15 seconds, so a fresh one is built here.
      const fresh = await buildKioskServer({ db: h.handle.db, ledger: postgresLedger(h.handle.db), allowedHosts: ['198.51.100.7:8180'], extraHosts: async () => open });
      expect((await fresh.inject({ method: 'GET', url: '/api/me', headers: { host: '192.0.2.21:8180' } })).statusCode).not.toBe(421);
      expect((await fresh.inject({ method: 'GET', url: '/api/me', headers: { host: '203.0.113.9:8180' } })).statusCode).toBe(421);
      await fresh.close();
    } finally {
      await kiosk.close();
    }
  });
});
