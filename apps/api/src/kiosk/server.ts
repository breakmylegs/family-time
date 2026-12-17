// The kiosk's own server (ADR 0015): a second Fastify instance in the api's process, listening on
// its own port, which Compose publishes on the server's LAN address only. Kiosk routes exist only
// here and parent routes only on the main server, so neither can be reached through the other.
//
// Every /api route needs a kiosk's bearer token, except pairing. Tokens are long-lived and
// revocable; there are no cookies here, so nothing a web page elsewhere could ride on.
import { randomUUID } from 'node:crypto';
import { maintenance, type Db } from '@family-time/db';
import type { LedgerPort } from '@family-time/ledger';
import { KioskAskRequest, KioskDoneRequest, KioskIdeaRequest, KioskJournalRequest, KioskRuleAskRequest, KioskSkillRequest, KioskPairRequest, KioskPlanRequest, KioskReflectionRequest, KioskUnlockRequest } from '@family-time/schemas';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RateLimiter } from '../auth/ratelimit.js';
import { EconomyError, askRequest, planSession } from '../economy/commands.js';
import type { Changes } from '../events.js';
import { addJournal, addSkill, askAboutRule, ExtrasError, kioskMine, oneAtATime, requireOwnPin } from '../family/extras.js';
import { FamilyError, tickChallenge } from '../family/whole.js';
import { loggerOptions, logPath } from '../logging.js';
import { registerStatic } from '../static.js';
import { audit } from '../audit.js';
import { pinMatches, pinOf, Tickets } from './pin.js';
import { addIdea, kioskChild, kioskDone, kioskFromToken, kioskHome, kioskMe, KioskError, kioskSlots, kioskTargets, MAX_OPEN_REQUESTS, openRequests, pairKiosk, saveReflection } from './commands.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** On the kiosk server: `public` (pairing, the app's files) or `device` (a paired kiosk). */
    kiosk?: 'public' | 'device';
  }
  interface FastifyRequest {
    kiosk?: { deviceId: string; householdId: string };
  }
}

/** A phone alert for parents: a job to approve, or a request. */
export type QueueAlert = (job: { kind: 'completion' | 'request'; id: string }) => Promise<void>;

export interface KioskServerDeps {
  db: Db;
  ledger: LedgerPort;
  now?: () => Date;
  logLevel?: string;
  logStream?: NodeJS.WritableStream;
  staticDir?: string;
  queueAlert?: QueueAlert;
  /** Wakes the reconciler: a planned session is a grant AdGuard must honour. */
  notifyChange?: () => Promise<void>;
  /** Tells the parents' open screens (Approvals) that something changed. */
  changes?: Changes;
  limiter?: RateLimiter;
  /** Host headers this listener answers to (`192.168.1.10:8180`), against DNS rebinding. Unset: any. */
  allowedHosts?: string[];
  /** More Host headers, read as it runs: the address tablets open, from Admin (ADR 0035). */
  extraHosts?: () => Promise<string[]>;
}

const Child = z.object({ child: z.uuid() });
const Job = z.object({ child: z.uuid(), task: z.uuid() });
const SlotQuery = z.object({ kind: z.enum(['service', 'group']), id: z.uuid(), minutes: z.coerce.number().pipe(z.union([z.literal(30), z.literal(60)])) });

export async function buildKioskServer(deps: KioskServerDeps): Promise<FastifyInstance> {
  const now = deps.now ?? (() => new Date());
  const limiter = deps.limiter ?? new RateLimiter();
  // The Admin address is read at most every 15 seconds, so a change applies almost at once.
  // One read at a time, shared by every request waiting on it.
  let extra: { hosts: string[]; at: number } | undefined;
  let reading: Promise<string[]> | undefined;
  const hostAllowed = async (host: string) => {
    if (deps.allowedHosts!.includes(host)) return true;
    if (!deps.extraHosts) return false;
    if (!extra || Date.now() - extra.at > 15_000) {
      reading ??= deps
        .extraHosts()
        .catch(() => [])
        .then((hosts) => {
          extra = { hosts, at: Date.now() };
          reading = undefined;
          return hosts;
        });
      return (await reading).includes(host);
    }
    return extra.hosts.includes(host);
  };
  const tickets = new Tickets();
  const app = Fastify({
    logger: loggerOptions('kiosk', deps.logLevel ?? 'info', deps.logStream),
    disableRequestLogging: true,
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    // The tablet talks to this port directly on the LAN: no proxy in front, so no forwarded headers.
    trustProxy: false,
    // Small by default: only the photo route takes more (below), so a large body sent to any other
    // path, with no token, is refused before it is read.
    bodyLimit: 8 * 1024,
  });
  app.removeContentTypeParser('text/plain');

  // Every kiosk route says who may call it, or the server will not start (as the main one does).
  app.addHook('onRoute', (route) => {
    if (!route.config?.kiosk && !route.config?.access) throw new Error(`Kiosk route ${String(route.method)} ${route.url} has no access rule.`);
  });

  app.addHook('onSend', async (_request, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('x-frame-options', 'DENY');
    // Only its own scripts and styles, and talking only to itself: an injected script, or a page
    // rewritten on the Wi-Fi, cannot load more or reach Fully Kiosk's interface from elsewhere.
    reply.header('content-security-policy', "default-src 'self'; img-src 'self' blob: data:; connect-src 'self'; style-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  });
  app.addHook('onResponse', async (request, reply) => {
    const fields = { event: 'request', method: request.method, path: logPath(request.url), status: reply.statusCode, ms: Math.round(reply.elapsedTime) };
    if (reply.statusCode >= 500) request.log.error(fields);
    else request.log.debug(fields);
  });

  // Default deny for the API: a route under /api without `kiosk: 'public'` needs a paired kiosk.
  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    if (deps.allowedHosts && !(await hostAllowed(String(request.headers.host ?? '')))) return reply.code(421).send({ error: 'wrong_host' });
    const url = request.routeOptions.url;
    // Nothing to write to at an unknown path: refused before any body is read.
    if (!url && request.method !== 'GET' && request.method !== 'HEAD') return reply.code(404).send({ error: 'not_found' });
    if (!url?.startsWith('/api')) return;
    const rule = request.routeOptions.config?.kiosk;
    if (rule === 'public') {
      const d = limiter.hit(`${url}|${request.ip}`, { max: 10, windowMs: 10 * 60_000 });
      if (!d.allowed) {
        if (d.firstRefusal) request.log.warn({ event: 'rate_limited', path: url });
        return reply.code(429).header('retry-after', String(d.retryAfterSeconds)).send({ error: 'rate_limited', message: 'Too many tries. Wait 10 minutes, then try again.' });
      }
      return;
    }
    const header = request.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const kiosk = token ? await kioskFromToken(deps.db, token, now()) : null;
    if (!kiosk) return reply.code(401).send({ error: 'unpaired', message: 'This kiosk needs setting up again. Ask a grown-up.' });
    request.kiosk = kiosk;
    // A child with a PIN needs this tablet's ticket for them, except to unlock.
    const childId = (request.params as { child?: string } | undefined)?.child;
    const unlocking = url.endsWith('/unlock');
    const pinHash = childId && !unlocking && /^[0-9a-f-]{36}$/i.test(childId) ? await pinOf(deps.db, kiosk.householdId, childId) : null;
    if (childId && pinHash) {
      const ticket = request.headers['x-kiosk-child'];
      if (!tickets.valid(typeof ticket === 'string' ? ticket : undefined, childId, kiosk.deviceId, pinHash, now())) {
        return reply.code(423).send({ error: 'locked', message: 'Tap your name, then type your four numbers.' });
      }
    }
    // Maintenance mode: the kiosk still shows everything, but asks the child to wait to change it.
    // Unlocking writes nothing lasting, so a child can still open their (read-only) home.
    if (request.method !== 'GET' && !unlocking && (await maintenance(deps.db, kiosk.householdId)).on) {
      return reply.code(503).send({ error: 'maintenance', message: 'Family time is having a quick tidy-up. Everything still works. Tap again in a little while.' });
    }
  });

  app.setNotFoundHandler(async (_request, reply) => reply.code(404).send({ error: 'not_found' }));
  app.setErrorHandler(async (error: unknown, request, reply) => {
    if (error instanceof KioskError || error instanceof EconomyError || error instanceof ExtrasError) return reply.code(error.status).send({ error: error.code, message: error.message });
    if (error instanceof z.ZodError) return reply.code(400).send({ error: 'invalid', message: error.issues[0]?.message ?? 'That did not look right.' });
    const e = error as { statusCode?: number; message?: string };
    const status = e.statusCode && e.statusCode >= 400 && e.statusCode < 500 ? e.statusCode : 500;
    if (status === 500) request.log.error({ event: 'unhandled_error', err: error });
    return reply.code(status).send({ error: status === 500 ? 'internal' : 'invalid', message: status === 500 ? 'Something went wrong. Try again in a minute.' : (e.message ?? 'That did not work.') });
  });

  const db = deps.db;
  const hh = (request: FastifyRequest) => request.kiosk!.householdId;
  const changed = async (householdId: string) => {
    deps.changes?.emit(householdId);
    await deps.notifyChange?.().catch(() => undefined);
  };
  const device = { config: { kiosk: 'device' as const } };

  app.post('/api/pair', { config: { kiosk: 'public' } }, async (request) => {
    const { code } = KioskPairRequest.parse(request.body);
    try {
      return await pairKiosk(db, code, now(), request.ip);
    } catch (err) {
      if (err instanceof KioskError && err.code === 'bad_code') request.log.info({ event: 'bad_code' });
      throw err;
    }
  });

  app.get('/api/me', device, async (request) => kioskMe(db, hh(request)));

  // The PIN for a child, when they have one. Eight tries per child per tablet each ten minutes.
  app.post<{ Params: { child: string } }>('/api/children/:child/unlock', device, async (request, reply) => {
    const { child } = Child.parse(request.params);
    const { pin } = KioskUnlockRequest.parse(request.body);
    await kioskChild(db, hh(request), child);
    const d = limiter.hit(`pin|${request.kiosk!.deviceId}|${child}`, { max: 8, windowMs: 10 * 60_000 });
    if (!d.allowed) {
      // Parents can see guessing in the audit log: once per ten minutes, not once per try.
      if (d.firstRefusal) await audit(db, { householdId: hh(request), actor: { label: 'kiosk' }, action: 'kiosk.pin.too_many_tries', targetType: 'person', targetId: child, after: { kiosk: request.kiosk!.deviceId } });
      return reply.code(429).header('retry-after', String(d.retryAfterSeconds)).send({ error: 'rate_limited', message: "Let's have a little break. Ask a grown-up to help, or try again soon." });
    }
    const stored = await pinOf(db, hh(request), child);
    if (!stored) return reply.code(409).send({ error: 'no_pin', message: "You don't need numbers any more. Tap your name." });
    if (!(await pinMatches(stored, pin))) return reply.code(403).send({ error: 'wrong_pin', message: "Those numbers don't match. Have another go, or ask a grown-up." });
    return { ticket: tickets.issue(child, request.kiosk!.deviceId, stored, now()) };
  });

  app.get<{ Params: { child: string } }>('/api/children/:child/home', device, async (request) => {
    const { child } = Child.parse(request.params);
    return kioskHome(db, deps.ledger, hh(request), child, now());
  });

  app.get<{ Params: { child: string } }>('/api/children/:child/targets', device, async (request) => {
    const { child } = Child.parse(request.params);
    await kioskChild(db, hh(request), child);
    return kioskTargets(db, hh(request));
  });

  app.get<{ Params: { child: string } }>('/api/children/:child/slots', device, async (request) => {
    const { child } = Child.parse(request.params);
    const q = SlotQuery.parse(request.query);
    return kioskSlots(db, deps.ledger, { householdId: hh(request), childId: child, target: { kind: q.kind, id: q.id }, minutes: q.minutes }, now());
  });

  app.post<{ Params: { child: string } }>('/api/children/:child/plan', device, async (request, reply) => {
    const { child } = Child.parse(request.params);
    const body = KioskPlanRequest.parse(request.body);
    await kioskChild(db, hh(request), child);
    const id = await planSession(db, deps.ledger, { childId: child, target: body.target, start: new Date(body.start), minutes: body.minutes }, now());
    await changed(hh(request));
    return reply.code(201).send({ id });
  });

  app.post<{ Params: { child: string } }>('/api/children/:child/ask', device, async (request, reply) => {
    const { child } = Child.parse(request.params);
    const body = KioskAskRequest.parse(request.body);
    // Counted and added under the child's lock, so a double tap can't make a fourth.
    const id = await oneAtATime(db, child, async (tx) => {
      if ((await openRequests(tx, hh(request), child)) >= MAX_OPEN_REQUESTS) {
        throw new KioskError('too_many', "You've asked for three things already. Wait for a grown-up to answer those first.", 409);
      }
      return askRequest(tx, { childId: child, target: body.target, start: new Date(body.start), minutes: body.minutes }, now());
    });
    await deps.queueAlert?.({ kind: 'request', id });
    await changed(hh(request));
    return reply.code(201).send({ id });
  });

  // The one route that takes a photo: a JPEG already shrunk on the tablet, as base64.
  app.post<{ Params: { child: string; task: string } }>('/api/children/:child/jobs/:task/done', { ...device, bodyLimit: 2_200_000 }, async (request, reply) => {
    const { child, task } = Job.parse(request.params);
    const body = KioskDoneRequest.parse(request.body ?? {});
    const id = await kioskDone(db, { householdId: hh(request), childId: child, taskId: task, photo: body.photo }, now());
    await deps.queueAlert?.({ kind: 'completion', id });
    await changed(hh(request));
    return reply.code(201).send({ id });
  });

  app.post<{ Params: { child: string } }>('/api/children/:child/ideas', device, async (request, reply) => {
    const { child } = Child.parse(request.params);
    const body = KioskIdeaRequest.parse(request.body);
    const id = await addIdea(db, { householdId: hh(request), childId: child, text: body.text, picture: body.picture }, now());
    return reply.code(201).send({ id });
  });

  app.post<{ Params: { child: string } }>('/api/children/:child/reflection', device, async (request) => {
    const { child } = Child.parse(request.params);
    // How was your week? is wellbeing data: like Me, it is the child's own when siblings share.
    await requireOwnPin(db, hh(request), child);
    const body = KioskReflectionRequest.parse(request.body);
    await saveReflection(db, { householdId: hh(request), childId: child, ...body }, now());
    await changed(hh(request));
    return { ok: true };
  });

  // The child's own page: what they did, what they can do, and their questions about rules.
  app.get<{ Params: { child: string } }>('/api/children/:child/mine', device, async (request) => {
    const { child } = Child.parse(request.params);
    await requireOwnPin(db, hh(request), child);
    return kioskMine(db, hh(request), child, now());
  });

  app.post<{ Params: { child: string } }>('/api/children/:child/journal', device, async (request, reply) => {
    const { child } = Child.parse(request.params);
    await requireOwnPin(db, hh(request), child);
    const body = KioskJournalRequest.parse(request.body);
    const id = await addJournal(db, { householdId: hh(request), childId: child, text: body.text, picture: body.picture }, now());
    await changed(hh(request));
    return reply.code(201).send({ id });
  });

  app.post<{ Params: { child: string } }>('/api/children/:child/skills', device, async (request, reply) => {
    const { child } = Child.parse(request.params);
    await requireOwnPin(db, hh(request), child);
    const body = KioskSkillRequest.parse(request.body);
    const id = await addSkill(db, { householdId: hh(request), childId: child, title: body.title, picture: body.picture }, now());
    await changed(hh(request));
    return reply.code(201).send({ id });
  });

  app.post<{ Params: { child: string } }>('/api/children/:child/rule-asks', device, async (request, reply) => {
    const { child } = Child.parse(request.params);
    await requireOwnPin(db, hh(request), child);
    const body = KioskRuleAskRequest.parse(request.body);
    const id = await askAboutRule(db, { householdId: hh(request), childId: child, text: body.text }, now());
    await changed(hh(request));
    return reply.code(201).send({ id });
  });

  // "We did it": once more towards the family challenge. Nothing is ever taken away.
  app.post<{ Params: { child: string } }>('/api/children/:child/challenge/tick', device, async (request) => {
    const { child } = Child.parse(request.params);
    await kioskChild(db, hh(request), child);
    try {
      const c = await tickChallenge(db, { householdId: hh(request), by: child }, now());
      await changed(hh(request));
      return { title: c.title, target: c.target, done: c.done };
    } catch (err) {
      if (err instanceof FamilyError) throw new KioskError(err.code, "There isn't a family challenge this week.", err.status);
      throw err;
    }
  });

  // The kiosk app itself: public, it holds nothing until paired.
  if (deps.staticDir) registerStatic(app, deps.staticDir);
  return app;
}
