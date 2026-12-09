// Sealing a password the owner types in Admin so only the worker can read it (ADR 0035). The worker's
// key is derived from the ledger signer key, which only the worker holds, so there is no new file to
// make. The worker publishes the matching public key; the api seals with it and can never open what
// it sealed. X25519 for the key exchange, HKDF-SHA256, AES-256-GCM. Node's own crypto only.
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { readSecret } from './secrets.js';
import type { Db } from './types.js';
import { households, settings } from './schema.js';

/** Where the worker publishes its public key, per household. Not an Admin setting. */
export const SEAL_PUBLIC_KEY = 'worker_seal_public_key';
const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex');

/** The worker's sealing key, from the ledger signer key. The same key always gives the same pair. */
export function sealKeyFrom(signerKey: string): { privateKey: KeyObject; publicKey: string } {
  const seed = Buffer.from(hkdfSync('sha256', Buffer.from(signerKey.trim(), 'utf8'), 'family-time', 'admin-seal-v1', 32));
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_X25519, seed]), format: 'der', type: 'pkcs8' });
  return { privateKey, publicKey: createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64') };
}

const keyFor = (shared: Buffer) => Buffer.from(hkdfSync('sha256', shared, 'family-time', 'admin-seal-aes-v1', 32));

/** Seals text for whoever holds the private half of publicKey (spki, base64). */
export function seal(text: string, publicKey: string): string {
  const recipient = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
  const eph = generateKeyPairSync('x25519');
  const key = keyFor(diffieHellman({ privateKey: eph.privateKey, publicKey: recipient }));
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const ephPub = eph.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  return ['v1', ephPub, iv.toString('base64'), body.toString('base64'), cipher.getAuthTag().toString('base64')].join('.');
}

/** Opens what seal made. Throws if it was sealed for another key, or changed since. */
export function unseal(sealed: string, privateKey: KeyObject): string {
  const [v, ephPub, iv, body, tag] = sealed.split('.');
  if (v !== 'v1' || !ephPub || !iv || !body || !tag) throw new Error('not a sealed value');
  const key = keyFor(diffieHellman({ privateKey, publicKey: createPublicKey({ key: Buffer.from(ephPub, 'base64'), format: 'der', type: 'spki' }) }));
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]).toString('utf8');
}

async function firstHousehold(db: Db): Promise<string | undefined> {
  const [h] = await db.select({ id: households.id }).from(households).orderBy(asc(households.createdAt)).limit(1);
  return h?.id;
}

/** The worker, at start: its public key, where the api can find it. */
export async function publishSealKey(db: Db, publicKey: string, now = new Date()): Promise<void> {
  const householdId = await firstHousehold(db);
  if (!householdId) return;
  await db
    .insert(settings)
    .values({ householdId, key: SEAL_PUBLIC_KEY, value: publicKey, updatedAt: now })
    .onConflictDoUpdate({ target: [settings.householdId, settings.key], set: { value: publicKey, updatedAt: now } });
}

/** The api: the worker's public key, to seal with. Undefined until the worker has started once. */
export async function sealPublicKey(db: Db, householdId: string): Promise<string | undefined> {
  const [row] = await db.select().from(settings).where(and(eq(settings.householdId, householdId), eq(settings.key, SEAL_PUBLIC_KEY)));
  return typeof row?.value === 'string' ? row.value : undefined;
}

/**
 * The worker and the commands run in it: AdGuard's password, from Admin when the owner set one
 * there, else from secrets/adguard_password as before. Publishes the worker's public key on the way,
 * so Admin can seal for it. A problem opening Admin's is passed on, and the file is used.
 */
export async function workerAdguardPassword(db: Db, env: NodeJS.ProcessEnv = process.env): Promise<{ password?: string; problem?: string }> {
  const signer = readSecret('LEDGER_SIGNER_KEY', env);
  if (signer) {
    const key = sealKeyFrom(signer);
    await publishSealKey(db, key.publicKey);
    const admin = await unsealedAdminSecret(db, 'adguard_password', key.privateKey);
    if (admin.value) return { password: admin.value };
    if (admin.problem) return { problem: admin.problem, ...(readSecret('ADGUARD_PASSWORD', env) ? { password: readSecret('ADGUARD_PASSWORD', env)! } : {}) };
  }
  const file = readSecret('ADGUARD_PASSWORD', env);
  return file ? { password: file } : {};
}

/**
 * The worker: a sealed secret the owner set in Admin, opened, or undefined when none is set. One it
 * cannot open (sealed before the signer key changed) is reported, and the file is used instead.
 */
export async function unsealedAdminSecret(db: Db, key: string, privateKey: KeyObject): Promise<{ value?: string; problem?: string }> {
  const householdId = await firstHousehold(db);
  if (!householdId) return {};
  const [row] = await db.select().from(settings).where(and(eq(settings.householdId, householdId), eq(settings.key, `admin.${key}`)));
  if (typeof row?.value !== 'string') return {};
  try {
    return { value: unseal(row.value, privateKey) };
  } catch {
    return { problem: `The ${key.replace(/_/g, ' ')} saved in Admin could not be opened, probably because the ledger signer key changed. Type it again in Admin.` };
  }
}
