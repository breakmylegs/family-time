// The owner's Admin settings (ADR 0035): read every section, change one setting at a time. Every
// change is checked, saved and written to the audit log.
import type { Db } from '@family-time/db';
import { AdminSettingChange, type AdminSettingsView } from '@family-time/schemas';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit.js';
import { adminValue, adminView, setAdminValue, settingDef } from '../admin/registry.js';
import { practiceView, requestPractice } from '../admin/practice.js';
import { parseBody } from './validate.js';

const PracticeAsk = z.object({ action: z.enum(['start', 'stop']), hours: z.number().int().min(1).max(12).optional() }, { message: 'Choose to start or stop the practice family.' });

export interface AdminRouteDeps {
  db: Db;
  now: () => Date;
  /** Told after a change that applies now, with the value in force. */
  onChange?: (key: string, value: unknown) => void;
  env?: NodeJS.ProcessEnv;
}

export async function adminRoutes(app: FastifyInstance, deps: AdminRouteDeps): Promise<void> {
  const { db, now } = deps;
  const env = deps.env ?? process.env;

  app.get('/api/admin/settings', { config: { access: 'system.manage' } }, async (request): Promise<AdminSettingsView> => ({
    sections: await adminView(db, request.auth!.person.householdId, env),
  }));

  // The practice family (ADR 0035): what was asked, and how the server's timer last left it. The link
  // is shown to the owner only, who can start a practice anyway.
  app.get('/api/admin/practice', { config: { access: 'system.manage' } }, async (request) => practiceView(db, request.auth!.person.householdId));
  app.post('/api/admin/practice', { config: { access: 'system.manage', rateLimit: { max: 10, windowMs: 60_000 } } }, async (request, reply) => {
    const body = parseBody(PracticeAsk, request, reply);
    if (!body) return reply;
    const person = request.auth!.person;
    await requestPractice(db, person.householdId, body.action, body.hours, now());
    await audit(db, { householdId: person.householdId, actor: { personId: person.id }, action: `practice.asked_${body.action}`, after: { hours: body.hours ?? null }, ip: request.ip }, request.log);
    return reply.code(202).send(await practiceView(db, person.householdId));
  });

  app.put<{ Params: { key: string } }>('/api/admin/settings/:key', { config: { access: 'system.manage', rateLimit: { max: 60, windowMs: 60_000 } } }, async (request, reply) => {
    const body = parseBody(AdminSettingChange, request, reply);
    if (!body) return reply;
    const def = settingDef(request.params.key);
    if (!def) return reply.code(404).send({ error: 'not_found', detail: "That setting isn't here any more. Reload the page to see the current list." });
    const person = request.auth!.person;
    const before = await adminValue(db, person.householdId, def.key, env);
    const result = await setAdminValue(db, person.householdId, def.key, body.value, now());
    if (!result.ok) return reply.code(400).send({ error: 'invalid', detail: result.detail });
    const after = await adminValue(db, person.householdId, def.key, env);
    // A secret is recorded only as set or not, never its value.
    const shown = (v: unknown) => (def.secret ? { set: v !== null && v !== undefined } : { value: v });
    await audit(db, { householdId: person.householdId, actor: { personId: person.id }, action: 'admin.setting', targetType: 'setting', targetId: def.key, before: shown(before.value), after: shown(after.value), ip: request.ip }, request.log);
    if (def.applies === 'now') deps.onChange?.(def.key, after.value);
    return { ok: true, value: def.secret ? null : after.value, source: after.source, applies: def.applies };
  });
}
