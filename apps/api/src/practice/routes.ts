// The practice server's persona picker (ADR 0033): with the link ft.sh printed, choose to be any of
// the practice family's adults on this phone or tablet. Children are practised the real way, on a
// kiosk paired from Settings. Only the practice server registers these routes, never the live api.
import { people, type Db } from '@family-time/db';
import { and, eq, ne } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { parseCookies } from '../auth/cookies.js';
import { sameToken, sha256 } from '../auth/tokens.js';
import { startSession } from '../routes/auth.js';

/** HttpOnly and SameSite=Strict: another site can never send it, so no other site can sign anyone in. */
export const PRACTICE_COOKIE = '__Host-ft_practice';

export interface PracticeConfig {
  /** SHA-256 of the key in the link, in hex. The key itself is never stored. */
  keySha256: string;
  /** When the practice server stops itself. */
  endsAt: Date;
  /** The practice kiosk's address on the home network. */
  kioskUrl?: string;
}

/** What is wrong with the practice server's settings, or nothing. Refuses any database but its own. */
export function practiceProblems(env: NodeJS.ProcessEnv, realNow = new Date()): string[] {
  const problems: string[] = [];
  if (env.PGDATABASE !== 'family_time_practice') problems.push(`PGDATABASE must be family_time_practice, never ${env.PGDATABASE ?? 'unset'}: the practice family must not touch the real one.`);
  if (!/^[0-9a-f]{64}$/.test(env.PRACTICE_KEY_SHA256 ?? '')) problems.push('PRACTICE_KEY_SHA256 must be the link key\'s SHA-256 in hex. Start it with ./scripts/ft.sh practice start.');
  const ends = Date.parse(env.PRACTICE_ENDS_AT ?? '');
  if (!Number.isFinite(ends) || ends <= realNow.getTime()) problems.push('PRACTICE_ENDS_AT must be a time still to come.');
  const origin = env.PRACTICE_ORIGIN ?? '';
  if (!/^https:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/.test(origin)) problems.push(`PRACTICE_ORIGIN must be the practice site's https address, such as https://practice.example, not "${origin}".`);
  return problems;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (reply: FastifyReply, status: number, title: string, body: string) =>
  reply
    .code(status)
    .header('content-type', 'text/html; charset=utf-8')
    .header('cache-control', 'no-store')
    .header('referrer-policy', 'no-referrer')
    .send(`<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title></head><body><h1>${esc(title)}</h1>${body}</body></html>`);

export function practiceRoutes(app: FastifyInstance, deps: { db: Db; now: () => Date; config: PracticeConfig }): void {
  const { db, config } = deps;
  const hasKey = (key: string | undefined) => Boolean(key) && sameToken(sha256(key!), config.keySha256);
  const fromCookie = (cookie: string | undefined) => hasKey(parseCookies(cookie)[PRACTICE_COOKIE]);
  const refuse = (reply: FastifyReply) => page(reply, 403, 'Not the practice link', '<p>Open the link that <code>./scripts/ft.sh practice start</code> printed. Each start makes a new one.</p>');

  // The link from the terminal. It is a page, not a redirect, so the next step is a click on this
  // site, which a Strict cookie needs.
  app.get<{ Querystring: { key?: string } }>('/practice/enter', { config: { access: 'public', rateLimit: { max: 20, windowMs: 60_000 } } }, async (request, reply) => {
    if (!hasKey(request.query.key)) return refuse(reply);
    const maxAge = Math.max(0, Math.floor((config.endsAt.getTime() - Date.now()) / 1000));
    reply.header('set-cookie', `${PRACTICE_COOKIE}=${encodeURIComponent(request.query.key!)}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`);
    return page(reply, 200, 'Practice family', '<p>This phone or tablet can now use the practice family.</p><p><a href="/practice">Choose who to be</a></p>');
  });

  app.get('/practice', { config: { access: 'public' } }, async (request, reply) => {
    if (!fromCookie(request.headers.cookie)) return refuse(reply);
    const adults = await db
      .select({ id: people.id, name: people.displayName, role: people.role })
      .from(people)
      .where(and(ne(people.role, 'child'), eq(people.active, true)))
      .orderBy(people.createdAt);
    const ends = config.endsAt.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
    const list = adults.map((a) => `<li><a href="/practice/as/${esc(a.id)}">${esc(a.name)}</a> (${esc(a.role)})</li>`).join('');
    const kiosk = config.kioskUrl
      ? `<p>For a child: open <code>${esc(config.kioskUrl)}</code> on the tablet or phone, then pair it with a code from Settings, signed in as Mum.</p>`
      : '';
    return page(reply, 200, 'Practice family: choose who to be', `<p>Nothing here reaches the real family, AdGuard or anyone's phone. It stops at ${esc(ends)}.</p><ul>${list}</ul>${kiosk}`);
  });

  // A GET on purpose: the Strict cookie is the guard, and a cross-site request never carries it.
  app.get<{ Params: { id: string } }>('/practice/as/:id', { config: { access: 'public' } }, async (request, reply) => {
    if (!fromCookie(request.headers.cookie)) return refuse(reply);
    if (!/^[0-9a-f-]{36}$/i.test(request.params.id)) return page(reply, 404, 'Not in the practice family', '<p><a href="/practice">Choose again</a></p>');
    const [person] = await db
      .select({ id: people.id })
      .from(people)
      .where(and(eq(people.id, request.params.id), ne(people.role, 'child'), eq(people.active, true)));
    if (!person) return page(reply, 404, 'Not in the practice family', '<p><a href="/practice">Choose again</a></p>');
    await startSession(reply, db, person.id, request.headers['user-agent'], deps.now());
    return reply.code(303).header('location', '/').send();
  });
}
