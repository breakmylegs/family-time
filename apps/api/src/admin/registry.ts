// The owner's Admin settings (ADR 0035). Every setting the server runs with is declared here once: its
// section, its words, how a value is checked, and when a change takes effect. Values live in the
// settings table under `admin.<key>`. Until the owner sets one, the value the server was started
// with (its old settings file, through the environment) still counts, so nothing changes on update.
import { seal, sealPublicKey, settings, type Db } from '@family-time/db';
import type { AdminSection, AdminSetting, AdminSettingValue } from '@family-time/schemas';
import { and, eq, like } from 'drizzle-orm';
import { z } from 'zod';

export const SECTIONS = [
  { id: 'system', title: 'System', intro: 'How Family time runs on your server.' },
  { id: 'network', title: 'Network and addresses', intro: 'Where people and tablets reach Family time.' },
  { id: 'blocking', title: 'Blocking', intro: 'The AdGuard Home that blocks apps and sites for the children.' },
  { id: 'sign-in', title: 'Sign-in', intro: 'How you and other parents sign in.' },
  { id: 'ledger', title: 'Points and pocket money', intro: 'Where every change to points and pocket money is kept.' },
  { id: 'ai', title: 'AI and connected apps', intro: 'Optional helpers that suggest changes for you to approve. Off until you switch them on.' },
  { id: 'backups', title: 'Backups', intro: 'Where the nightly backup goes.' },
  { id: 'practice', title: 'Practice family', intro: 'A made-up family for trying Family time on your phones and tablets.' },
  { id: 'kiosks', title: 'Kiosks', intro: "The children's tablets." },
] as const;
export type SectionId = (typeof SECTIONS)[number]['id'];

/** A plain http address with an optional port, as a tablet on the home Wi-Fi opens it. */
const HttpAddress = z
  .string({ message: 'Use an address like http://192.0.2.21:8180.' })
  .trim()
  // A trailing / is what people paste, and means the same.
  .transform((v) => v.replace(/\/$/, ''))
  .pipe(z.string().regex(/^http:\/\/[A-Za-z0-9.-]+(:[0-9]{2,5})?$/, 'Use an address like http://192.0.2.21:8180. Start with http:// and put nothing after the port number.'));

const WHOLE_1_TO_5 = 'Use a whole number from 1 to 5.';
const NO_SUCH_SETTING = "That setting isn't here any more. Reload the page to see the current list.";

export interface SettingDef {
  key: string;
  section: SectionId;
  label: string;
  help: string;
  input: AdminSetting['input'];
  choices?: { value: string; label: string }[];
  placeholder?: string;
  applies: AdminSetting['applies'];
  schema: z.ZodType<string | number | boolean>;
  /** The value from the server's environment, for installs set up before Admin settings. Never for a secret. */
  fromServer?: (env: NodeJS.ProcessEnv) => string | number | boolean | undefined;
  fallback: string | number | boolean | null;
  /**
   * A password or key the owner types in (ADR 0035). Its value is never sent back to the browser
   * or written to the audit log, only whether one is set, and it never comes from the environment.
   */
  secret?: boolean;
  /**
   * The deployment variable it stands for, when update.sh, ft.sh or Docker need it before the app
   * runs (ADR 0035). `deploy-settings` prints these, and the scripts check each again.
   */
  deployVar?: string;
  /** For a setting that stands for more than one variable: the lines it gives, from its value. */
  deployLines?: (value: string) => string[];
}

const Ipv4 = z
  .string({ message: 'Use an address like 192.0.2.10.' })
  .trim()
  .regex(/^[0-9]{1,3}(\.[0-9]{1,3}){3}$/, 'Use an address like 192.0.2.10.')
  .refine((v) => v.split('.').every((n) => Number(n) <= 255), 'Each part of the address is a number from 0 to 255.');
const Port = z.coerce
  .number({ message: 'Use a port number from 1024 to 65535.' })
  .int({ message: 'Use a port number from 1024 to 65535.' })
  .min(1024, 'Use a port number from 1024 to 65535.')
  .max(65535, 'Use a port number from 1024 to 65535.');
// As a string: the database can hand a stored '1' back as the number 1.
const YesNo = z.preprocess((v) => (typeof v === 'number' ? String(v) : v), z.enum(['1', '0'], { message: 'Pick one of the choices in the list.' }));
// The same characters backup.sh has always allowed in backup.env: a path or a restic address.
const RepoAddress = z
  .string({ message: 'Use a folder like /mnt/backup/family-time/data, or a restic address.' })
  .trim()
  .regex(/^[A-Za-z0-9_./:@%+=-]{1,300}$/, 'Use a folder like /mnt/backup/family-time/data, or a restic address, with no spaces.');
const YES_NO = [
  { value: '0', label: 'No' },
  { value: '1', label: 'Yes' },
];

export const SETTINGS: SettingDef[] = [
  {
    key: 'log_level',
    section: 'system',
    label: 'How much the server logs',
    help: '"Normal" suits almost every home. "Everything" helps track down a fault, but fills the server\'s disk faster, so switch it back afterwards. Picking one saves it.',
    input: 'choice',
    choices: [
      { value: 'warn', label: 'Problems only' },
      { value: 'info', label: 'Normal' },
      { value: 'debug', label: 'Everything' },
    ],
    applies: 'now',
    schema: z.enum(['warn', 'info', 'debug'], { message: 'Pick one of the choices in the list.' }),
    fromServer: (env) => (env.LOG_LEVEL && ['warn', 'info', 'debug'].includes(env.LOG_LEVEL) ? env.LOG_LEVEL : undefined),
    fallback: 'info',
  },
  {
    key: 'kiosk_public_url',
    section: 'kiosks',
    label: 'Address for kiosk tablets',
    help: 'Shown with each kiosk code, so you know what to open on a tablet. Leave it empty if tablets open Family time at its usual address. Fill it in only if they use a different one, such as a name you set up on your home network.',
    input: 'url',
    placeholder: 'http://192.0.2.21:8180',
    applies: 'now',
    schema: HttpAddress,
    fromServer: (env) => env.KIOSK_PUBLIC_URL || undefined,
    fallback: null,
    deployVar: 'KIOSK_PUBLIC_URL',
  },
  {
    key: 'trusted_proxy_hops',
    section: 'network',
    label: 'Web servers in front of Family time',
    help: "Leave this at 1 unless you added another web server in front of Family time. It counts the web servers, such as Caddy, that a visit passes through first. If it's wrong, sign-in limits and the audit log record the wrong address for each visit.",
    input: 'number',
    applies: 'next-update',
    // At least 1: the api always sits behind Caddy, and 0 would put every visitor in one sign-in
    // limit, so anyone could lock the parents out. Checked again whenever it is read.
    schema: z.coerce
      .number({ message: WHOLE_1_TO_5 })
      .int({ message: WHOLE_1_TO_5 })
      .min(1, WHOLE_1_TO_5)
      .max(5, WHOLE_1_TO_5),
    fromServer: (env) => (env.TRUSTED_PROXY_HOPS && /^[1-5]$/.test(env.TRUSTED_PROXY_HOPS) ? Number(env.TRUSTED_PROXY_HOPS) : undefined),
    fallback: 1,
  },
  {
    key: 'lan_ip',
    section: 'network',
    label: "The server's address for kiosks",
    help: 'Where the kiosk, and the bundled AdGuard if you use it, can be reached: usually the server\'s address on your home network. If the server is elsewhere and reached over a VPN, its address there.',
    input: 'text',
    placeholder: '192.0.2.10',
    applies: 'next-update',
    schema: Ipv4,
    fromServer: (env) => (env.KIOSK_LAN_URL ? new URL(env.KIOSK_LAN_URL).hostname : undefined),
    fallback: null,
    deployVar: 'LAN_IP',
  },
  {
    key: 'kiosk_port',
    section: 'kiosks',
    label: 'Kiosk port',
    help: 'The port tablets open the kiosk on. 8180 unless something else on the server uses it.',
    input: 'number',
    placeholder: '8180',
    applies: 'next-update',
    schema: Port,
    fromServer: (env) => (env.KIOSK_LAN_URL ? Number(new URL(env.KIOSK_LAN_URL).port) || undefined : undefined),
    fallback: 8180,
    deployVar: 'KIOSK_HOST_PORT',
  },
  {
    key: 'adguard_mode',
    section: 'blocking',
    label: 'Which AdGuard Home',
    help: 'Your own AdGuard Home somewhere on your home network, or the one Family time can run itself on this server.',
    input: 'choice',
    choices: [
      { value: 'external', label: 'My own, on my home network' },
      { value: 'bundled', label: 'The one Family time runs' },
    ],
    applies: 'next-update',
    schema: z.enum(['external', 'bundled'], { message: 'Pick one of the choices in the list.' }),
    fromServer: (env) => (env.ADGUARD_MODE === 'external' || env.ADGUARD_MODE === 'bundled' ? env.ADGUARD_MODE : undefined),
    fallback: null,
    deployVar: 'ADGUARD_MODE',
  },
  {
    key: 'adguard_url',
    section: 'blocking',
    label: "AdGuard Home's address",
    help: "Where Family time reaches AdGuard Home's settings. For the one Family time runs, http://adguard:3000.",
    input: 'url',
    placeholder: 'https://192.0.2.53',
    applies: 'next-update',
    schema: z
      .string({ message: 'Use an address like https://192.0.2.53.' })
      .trim()
      .transform((v) => v.replace(/\/$/, ''))
      .pipe(z.string().regex(/^https?:\/\/[A-Za-z0-9.-]+(:[0-9]{2,5})?$/, 'Use an address like https://192.0.2.53. Start with http:// or https:// and put nothing after the port number.')),
    fromServer: (env) => env.ADGUARD_URL || undefined,
    fallback: null,
    deployVar: 'ADGUARD_URL',
  },
  {
    key: 'adguard_user',
    section: 'blocking',
    label: "Family time's user name in AdGuard Home",
    help: 'The AdGuard Home user Family time signs in as. Its password stays on the server, where init.sh made it.',
    input: 'text',
    placeholder: 'familytime',
    applies: 'next-update',
    schema: z.string({ message: 'Use letters, numbers, dots, dashes, underscores or @.' }).trim().regex(/^[A-Za-z0-9._@-]{1,64}$/, 'Use letters, numbers, dots, dashes, underscores or @.'),
    fromServer: (env) => env.ADGUARD_USER || undefined,
    fallback: null,
    deployVar: 'ADGUARD_USER',
  },
  {
    key: 'adguard_password',
    section: 'blocking',
    label: "Family time's password in AdGuard Home",
    help: "The password of that AdGuard Home user. It is locked so only the part of Family time that talks to AdGuard can read it; this screen never shows it again. Leave it empty to keep the one made when Family time was installed.",
    input: 'text',
    applies: 'next-update',
    schema: z.string({ message: 'Use at least 8 characters.' }).min(8, 'Use at least 8 characters.').max(200, 'Use at most 200 characters.'),
    fallback: null,
    secret: true,
    // Never the password: only that one is set here, so update.sh leaves its own check to the worker.
    deployLines: () => ['ADGUARD_PASSWORD_IN_ADMIN=1'],
  },
  {
    key: 'adguard_ca',
    section: 'blocking',
    label: "Trust AdGuard Home's own certificate",
    help: "Yes only if your AdGuard Home uses https with a certificate it made itself. Family time then trusts that certificate for AdGuard alone, nothing else. Put the certificate in secrets/adguard_ca.pem on the server.",
    input: 'choice',
    choices: YES_NO,
    applies: 'next-update',
    schema: YesNo,
    fromServer: (env) => (env.ADGUARD_CA_FILE ? '1' : undefined),
    fallback: '0',
    deployVar: 'ADGUARD_CA',
  },
  {
    key: 'adguard_allow_untested',
    section: 'blocking',
    label: 'Allow an AdGuard Home version not yet tested',
    help: 'Family time is tested with AdGuard Home v0.107.79. Yes lets it carry on with a newer one, with a warning. Leave it at No unless asked.',
    input: 'choice',
    choices: YES_NO,
    applies: 'next-update',
    schema: YesNo,
    fromServer: (env) => (env.ADGUARD_ALLOW_UNTESTED === '1' ? '1' : undefined),
    fallback: '0',
    deployVar: 'ADGUARD_ALLOW_UNTESTED',
  },
  {
    key: 'ledger_adapter',
    section: 'ledger',
    label: 'Where points and pocket money are kept',
    help: "Family time's own database, or a copy on the Besu ledger as well, which no one can quietly change afterwards. Moving to Besu needs its keys first: see docs/setup/besu.md, then ./scripts/ft.sh ledger-deploy after the update.",
    input: 'choice',
    choices: [
      { value: 'postgres', label: "Family time's database" },
      { value: 'besu', label: 'The database, and the Besu ledger' },
    ],
    applies: 'next-update',
    schema: z.enum(['postgres', 'besu'], { message: 'Pick one of the choices in the list.' }),
    fromServer: (env) => (env.LEDGER_ADAPTER === 'besu' || env.LEDGER_ADAPTER === 'postgres' ? env.LEDGER_ADAPTER : undefined),
    fallback: 'postgres',
    // The ledger and whether Besu's containers run, together, so they never disagree.
    deployLines: (v) => [`LEDGER_ADAPTER=${v}`, `FT_PROFILE_BESU=${v === 'besu' ? 1 : 0}`],
  },
  {
    key: 'local_ai',
    section: 'ai',
    label: 'Run AI on this server',
    help: 'Yes runs Ollama here, so suggestions never leave the house. It needs a few GB of memory. Then download a model with ./scripts/ft.sh ollama-pull llama3.2.',
    input: 'choice',
    choices: YES_NO,
    applies: 'next-update',
    schema: YesNo,
    fallback: '0',
    deployLines: (v) => [`FT_PROFILE_AI=${v}`],
  },
  {
    key: 'backup_repo',
    section: 'backups',
    label: 'Where the nightly backup goes',
    help: 'A folder on another disk, or a restic repository address, such as /mnt/backup/family-time/data or sftp:backup.example:/family-time/data. Takes effect from the next backup.',
    input: 'text',
    placeholder: '/mnt/backup/family-time/data',
    applies: 'now',
    schema: RepoAddress,
    fallback: null,
    deployVar: 'BACKUP_REPO',
  },
  {
    key: 'backup_keys_repo',
    section: 'backups',
    label: 'Where the keys backup goes',
    help: 'A second place, ideally somewhere other than the nightly backup, for the server\'s keys. You need it, and its password, to bring Family time back on a new server.',
    input: 'text',
    placeholder: '/mnt/backup/family-time/keys',
    applies: 'now',
    schema: RepoAddress,
    fallback: null,
    deployVar: 'BACKUP_KEYS_REPO',
  },
  {
    key: 'practice_origin',
    section: 'practice',
    label: "The practice family's web address",
    help: 'Its own address, which your web server sends to the practice family. It must be different from the real one.',
    input: 'url',
    placeholder: 'https://practice.example.com',
    applies: 'next-update',
    schema: z
      .string({ message: 'Use an address like https://practice.example.com.' })
      .trim()
      .transform((v) => v.replace(/\/$/, ''))
      .pipe(z.string().regex(/^https:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/, 'Use an address like https://practice.example.com, starting with https:// and with nothing after the name.')),
    fallback: null,
    deployVar: 'PRACTICE_ORIGIN',
  },
  {
    key: 'practice_kiosk_port',
    section: 'practice',
    label: "The practice kiosk's port",
    help: '8181 unless something else on the server uses it.',
    input: 'number',
    placeholder: '8181',
    applies: 'next-update',
    schema: Port,
    fallback: 8181,
    deployVar: 'PRACTICE_KIOSK_PORT',
  },
  {
    key: 'practice_kiosk_public_url',
    section: 'practice',
    label: 'Address for practice kiosk tablets',
    help: 'Like the real kiosk\'s: fill it in only if tablets open the practice kiosk at a different address.',
    input: 'url',
    placeholder: 'http://192.0.2.21:8181',
    applies: 'next-update',
    schema: HttpAddress,
    fallback: null,
    deployVar: 'PRACTICE_KIOSK_PUBLIC_URL',
  },
];

/**
 * The deployment variables the owner set in Admin, as `NAME=value` lines (ADR 0035). Only values set
 * here, so the server's files still count for the rest until they move. Each value has passed its
 * setting's check; update.sh checks every line again before using it.
 */
export async function deploySettings(db: Db, householdId: string): Promise<string[]> {
  const lines: string[] = [];
  for (const def of SETTINGS) {
    if (!def.deployVar && !def.deployLines) continue;
    // A secret never gives its value: only its fixed lines, saying that one is set.
    if (def.secret && !def.deployLines) continue;
    const v = await adminValue(db, householdId, def.key, {});
    if (v.source !== 'admin' || v.value === null) continue;
    if (def.deployLines) lines.push(...def.deployLines(def.secret ? '' : String(v.value)));
    else lines.push(`${def.deployVar}=${String(v.value)}`);
  }
  return lines;
}

/**
 * The server's old settings files, moved into Admin (ADR 0035): `NAME=value` lines as the files hold
 * them. Only settings not already set in Admin are filled, so the owner's choices always win, and
 * each value passes its setting's own check, as if typed. Returns the settings it filled.
 */
export async function importAdminSettings(db: Db, householdId: string, lines: string[], now: Date): Promise<string[]> {
  const byVar = new Map<string, string>();
  for (const def of SETTINGS) if (def.deployVar) byVar.set(def.deployVar, def.key);
  byVar.set('KIOSK_PUBLIC_URL', 'kiosk_public_url');
  byVar.set('LEDGER_ADAPTER', 'ledger_adapter');
  const values = new Map<string, string>();
  for (const line of lines) {
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const name = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (name === 'COMPOSE_PROFILES') {
      values.set('local_ai', value.split(',').includes('ai-local') ? '1' : '0');
      continue;
    }
    const key = byVar.get(name);
    if (key && value) values.set(key, value);
  }
  const filled: string[] = [];
  for (const [key, value] of values) {
    if ((await adminValue(db, householdId, key, {})).source === 'admin') continue;
    const r = await setAdminValue(db, householdId, key, value, now);
    if (r.ok) filled.push(key);
  }
  return filled;
}

// Looked up in SETTINGS each time, never in a copy, so the list is the only place a setting lives.
export const settingDef = (key: string) => SETTINGS.find((s) => s.key === key);
const stored = (key: string) => `admin.${key}`;

/** The value if it passes the setting's own check, else undefined. */
const checked = (def: SettingDef, value: unknown) => {
  if (value === undefined || value === null) return undefined;
  // A secret is stored sealed for the worker: what counts is that it is a sealed value.
  if (def.secret) return typeof value === 'string' && value.startsWith('v1.') ? value : undefined;
  const r = def.schema.safeParse(value);
  return r.success ? (r.data as AdminSettingValue) : undefined;
};

/**
 * Where a value comes from. A saved value and the server's own are checked again here, not only
 * when saved, so a row written any other way (a restored backup, hand-written SQL) can never put
 * an out-of-range value in force: it is ignored, as if unset.
 */
function resolve(def: SettingDef, row: { value: unknown; updatedAt: Date } | undefined, env: NodeJS.ProcessEnv) {
  const saved = row ? checked(def, row.value) : undefined;
  const server = checked(def, def.secret ? undefined : def.fromServer?.(env));
  if (saved !== undefined) return { value: saved, source: 'admin' as const, updatedAt: row!.updatedAt, server };
  if (server !== undefined) return { value: server, source: 'server' as const, updatedAt: null, server };
  return { value: def.fallback, source: 'default' as const, updatedAt: null, server };
}

/** A setting's value now, and where it comes from. */
export async function adminValue(db: Db, householdId: string, key: string, env: NodeJS.ProcessEnv = process.env) {
  const def = settingDef(key);
  if (!def) throw new Error(`No Admin setting called ${key}`);
  const [row] = await db.select().from(settings).where(and(eq(settings.householdId, householdId), eq(settings.key, stored(key))));
  const { value, source, updatedAt } = resolve(def, row, env);
  return { value, source, updatedAt };
}

/** Every section with its settings, for the Admin screen. Sections with nothing in them yet are left out. */
export async function adminView(db: Db, householdId: string, env: NodeJS.ProcessEnv = process.env): Promise<AdminSection[]> {
  const rows = await db.select().from(settings).where(and(eq(settings.householdId, householdId), like(settings.key, 'admin.%')));
  const saved = new Map(rows.map((r) => [r.key, r]));
  const one = (def: SettingDef): AdminSetting => {
    const row = saved.get(stored(def.key));
    const r = resolve(def, row, env);
    const source = r.source;
    // A secret's value never leaves the server: only whether one is set.
    const value = def.secret ? null : r.value;
    const server = r.server;
    return {
      key: def.key,
      label: def.label,
      help: def.help,
      input: def.input,
      ...(def.choices ? { choices: def.choices } : {}),
      ...(def.placeholder ? { placeholder: def.placeholder } : {}),
      applies: def.applies,
      value,
      source,
      hasServerValue: server !== undefined,
      secret: Boolean(def.secret),
      isSet: r.value !== null && r.value !== undefined,
      updatedAt: r.updatedAt ? r.updatedAt.toISOString() : null,
    };
  };
  return SECTIONS.map((s) => ({ ...s, settings: SETTINGS.filter((d) => d.section === s.id).map(one) })).filter((s) => s.settings.length);
}

/** Checks and saves a value; null clears it, back to the server's old setting or the default. */
export async function setAdminValue(db: Db, householdId: string, key: string, value: unknown, now: Date): Promise<{ ok: true; value: AdminSettingValue } | { ok: false; detail: string }> {
  const def = settingDef(key);
  if (!def) return { ok: false, detail: NO_SUCH_SETTING };
  if (value === null || value === '') {
    await db.delete(settings).where(and(eq(settings.householdId, householdId), eq(settings.key, stored(key))));
    return { ok: true, value: null };
  }
  const parsed = def.schema.safeParse(value);
  if (!parsed.success) return { ok: false, detail: parsed.error.issues[0]?.message ?? "That didn't save. Check the value and try again." };
  let toStore: AdminSettingValue = parsed.data;
  if (def.secret) {
    // Sealed for the worker before it is stored: the api can never open it again (ADR 0035).
    const publicKey = await sealPublicKey(db, householdId);
    if (!publicKey) return { ok: false, detail: "Family time's worker hasn't started yet, so this can't be saved safely. Try again in a minute." };
    toStore = seal(String(parsed.data), publicKey);
  }
  await db
    .insert(settings)
    .values({ householdId, key: stored(key), value: toStore, updatedAt: now })
    .onConflictDoUpdate({ target: [settings.householdId, settings.key], set: { value: toStore, updatedAt: now } });
  if (def.secret) return { ok: true, value: null };
  return { ok: true, value: parsed.data };
}
