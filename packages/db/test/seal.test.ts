// A password typed in Admin, sealed so only the worker can open it (ADR 0035).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { households, publishSealKey, seal, sealKeyFrom, sealPublicKey, settings, unseal, workerAdguardPassword } from '../src/index.js';
import { testDb, type TestDb } from '../src/testing.js';

let handle: TestDb | undefined;
let dir: string | undefined;
afterEach(async () => {
  await handle?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
  handle = dir = undefined;
});

const SIGNER = `0x${'1'.repeat(64)}`;

describe('sealing for the worker', () => {
  it('opens with the worker key only, and refuses anything changed', () => {
    const worker = sealKeyFrom(SIGNER);
    const sealed = seal('not-real-adguard-pw', worker.publicKey);
    expect(sealed).not.toContain('not-real-adguard-pw');
    expect(sealed.startsWith('v1.')).toBe(true);
    expect(unseal(sealed, worker.privateKey)).toBe('not-real-adguard-pw');
    // The same signer key always gives the same pair; another never opens it.
    expect(sealKeyFrom(SIGNER).publicKey).toBe(worker.publicKey);
    expect(() => unseal(sealed, sealKeyFrom(`0x${'2'.repeat(64)}`).privateKey)).toThrow();
    const parts = sealed.split('.');
    parts[3] = Buffer.from('changed').toString('base64');
    expect(() => unseal(parts.join('.'), worker.privateKey)).toThrow();
    // Two seals of the same text differ, so nothing can be learnt by comparing them.
    expect(seal('not-real-adguard-pw', worker.publicKey)).not.toBe(sealed);
  });
});

describe("the worker's AdGuard password", () => {
  async function setUp(files: { signer?: string; adguard?: string }) {
    handle = await testDb();
    const [hh] = await handle.db.insert(households).values({ name: 'The Testers' }).returning();
    dir = mkdtempSync(join(tmpdir(), 'ft-seal-'));
    const env: NodeJS.ProcessEnv = {};
    if (files.signer) {
      writeFileSync(join(dir, 'signer'), files.signer);
      env.LEDGER_SIGNER_KEY_FILE = join(dir, 'signer');
    }
    if (files.adguard) {
      writeFileSync(join(dir, 'adguard'), files.adguard);
      env.ADGUARD_PASSWORD_FILE = join(dir, 'adguard');
    }
    return { db: handle.db, householdId: hh!.id, env };
  }
  const saveSealed = (db: TestDb['db'], householdId: string, value: string) => db.insert(settings).values({ householdId, key: 'admin.adguard_password', value });

  it('uses the file until one is set in Admin, and publishes its public key on the way', async () => {
    const { db, householdId, env } = await setUp({ signer: SIGNER, adguard: 'from-the-file' });
    expect(await workerAdguardPassword(db, env)).toEqual({ password: 'from-the-file' });
    expect(await sealPublicKey(db, householdId)).toBe(sealKeyFrom(SIGNER).publicKey);
  });

  it("prefers Admin's, sealed for it", async () => {
    const { db, householdId, env } = await setUp({ signer: SIGNER, adguard: 'from-the-file' });
    await publishSealKey(db, sealKeyFrom(SIGNER).publicKey);
    await saveSealed(db, householdId, seal('from-admin', (await sealPublicKey(db, householdId))!));
    expect(await workerAdguardPassword(db, env)).toEqual({ password: 'from-admin' });
  });

  it('says so, and uses the file, when the signer key changed since it was sealed', async () => {
    const { db, householdId, env } = await setUp({ signer: SIGNER, adguard: 'from-the-file' });
    await saveSealed(db, householdId, seal('from-admin', sealKeyFrom(`0x${'3'.repeat(64)}`).publicKey));
    const r = await workerAdguardPassword(db, env);
    expect(r.password).toBe('from-the-file');
    expect(r.problem).toMatch(/could not be opened.*Type it again in Admin/);
  });

  it('works as before with no signer key', async () => {
    const { db, env } = await setUp({ adguard: 'from-the-file' });
    expect(await workerAdguardPassword(db, env)).toEqual({ password: 'from-the-file' });
  });
});
