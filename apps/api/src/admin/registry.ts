// The owner's Admin settings (ADR 0035). Every setting the server runs with is declared here once: its
// section, its words, how a value is checked, and when a change takes effect. Values live in the
// settings table under `admin.<key>`. Until the owner sets one, the value the server was started
// with (its old settings file, through the environment) still counts, so nothing changes on update.
import { settings, type Db } from '@family-time/db';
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
}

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
];

// Looked up in SETTINGS each time, never in a copy, so the list is the only place a setting lives.
export const settingDef = (key: string) => SETTINGS.find((s) => s.key === key);
const stored = (key: string) => `admin.${key}`;

/** The value if it passes the setting's own check, else undefined. */
const checked = (def: SettingDef, value: unknown) => {
  if (value === undefined || value === null) return undefined;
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
  await db
    .insert(settings)
    .values({ householdId, key: stored(key), value: parsed.data, updatedAt: now })
    .onConflictDoUpdate({ target: [settings.householdId, settings.key], set: { value: parsed.data, updatedAt: now } });
  return { ok: true, value: parsed.data };
}
