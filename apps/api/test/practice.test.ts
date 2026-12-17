// The practice server's persona picker and its settings (ADR 0033).
import { households, people } from '@family-time/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256 } from '../src/auth/tokens.js';
import { seedDemo } from '../src/practice/family.js';
import { PRACTICE_COOKIE, practiceProblems, practiceRoutes } from '../src/practice/routes.js';
import { harness, NOW, type Harness } from './helpers.js';

const KEY = 'practice-link-key-for-tests';
const ORIGIN = 'https://practice.example';
let h: Harness;
let family: Awaited<ReturnType<typeof seedDemo>>;

beforeAll(async () => {
  h = await harness();
  family = await seedDemo(h.handle.db, ORIGIN, 'The practice family');
  practiceRoutes(h.app, { db: h.handle.db, now: () => NOW, config: { keySha256: sha256(KEY), endsAt: new Date(Date.now() + 3_600_000), kioskUrl: 'http://192.0.2.10:8181' } });
});
afterAll(() => h.close());

const enter = (key: string) => h.app.inject({ method: 'GET', url: `/practice/enter?key=${encodeURIComponent(key)}` });
const withKey = { cookie: `${PRACTICE_COOKIE}=${encodeURIComponent(KEY)}` };

describe('the practice link', () => {
  it('sets a Strict, HttpOnly, Secure cookie for the right key, as a page rather than a redirect', async () => {
    const res = await enter(KEY);
    expect(res.statusCode).toBe(200);
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toMatch(new RegExp(`^${PRACTICE_COOKIE}=`));
    for (const part of ['Path=/', 'Secure', 'HttpOnly', 'SameSite=Strict']) expect(cookie).toContain(part);
    expect(cookie).toMatch(/Max-Age=(3[45]\d\d|3600)/);
    expect(res.body).toContain('href="/practice"');
  });

  it('refuses a wrong or missing key, and sets nothing', async () => {
    for (const key of ['', 'not-the-key', `${KEY}x`]) {
      const res = await enter(key);
      expect(res.statusCode).toBe(403);
      expect(res.headers['set-cookie']).toBeUndefined();
    }
  });
});

describe('choosing who to be', () => {
  it('lists the adults only, and the practice kiosk', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/practice', headers: withKey });
    expect(res.statusCode).toBe(200);
    for (const p of [family.mum, family.dad, family.gran]) expect(res.body).toContain(`/practice/as/${p.id}`);
    for (const c of [family.ollie, family.jamie]) expect(res.body).not.toContain(c.id);
    expect(res.body).toContain('http://192.0.2.10:8181');
  });

  it('signs in as the chosen adult, who can then use the app as that person', async () => {
    const res = await h.app.inject({ method: 'GET', url: `/practice/as/${family.dad.id}`, headers: withKey });
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toBe('/');
    const cookies = (res.headers['set-cookie'] as string[]).map((c) => c.split(';')[0]!).join('; ');
    expect(cookies).toMatch(/__Host-ft_session=/);
    const me = await h.app.inject({ method: 'GET', url: '/api/me', headers: { cookie: cookies } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ displayName: 'Dad', role: 'parent', householdName: 'The practice family' });
  });

  it('never signs in as a child, someone not in the family, or without the link', async () => {
    const child = await h.app.inject({ method: 'GET', url: `/practice/as/${family.ollie.id}`, headers: withKey });
    expect(child.statusCode).toBe(404);
    expect(child.headers['set-cookie']).toBeUndefined();
    for (const id of ['00000000-0000-4000-8000-000000000000', 'not-a-uuid']) {
      const res = await h.app.inject({ method: 'GET', url: `/practice/as/${id}`, headers: withKey });
      expect(res.statusCode).toBe(404);
    }
    for (const headers of [{}, { cookie: `${PRACTICE_COOKIE}=wrong` }]) {
      for (const url of ['/practice', `/practice/as/${family.mum.id}`]) {
        const res = await h.app.inject({ method: 'GET', url, headers });
        expect(res.statusCode).toBe(403);
        expect(res.headers['set-cookie']).toBeUndefined();
      }
    }
  });

  it('never signs in as someone no longer active', async () => {
    await h.handle.db.update(people).set({ active: false }).where(eq(people.id, family.gran.id));
    const res = await h.app.inject({ method: 'GET', url: `/practice/as/${family.gran.id}`, headers: withKey });
    expect(res.statusCode).toBe(404);
    await h.handle.db.update(people).set({ active: true }).where(eq(people.id, family.gran.id));
  });

  it('is the practice family, with its own origin', async () => {
    const [hh] = await h.handle.db.select().from(households);
    expect(hh?.name).toBe('The practice family');
  });
});

describe("the practice server's settings", () => {
  const good = {
    PGDATABASE: 'family_time_practice',
    PRACTICE_KEY_SHA256: sha256(KEY),
    PRACTICE_ENDS_AT: '2026-12-07T23:00:00Z',
    PRACTICE_ORIGIN: ORIGIN,
  };
  const at = new Date('2026-12-07T20:00:00Z');

  it('are accepted when right', () => {
    expect(practiceProblems(good, at)).toEqual([]);
  });

  it('refuse the family database, or any other', () => {
    for (const PGDATABASE of ['family_time', 'postgres', undefined]) {
      expect(practiceProblems({ ...good, PGDATABASE }, at).join(' ')).toMatch(/PGDATABASE must be family_time_practice/);
    }
  });

  it('refuse a missing key, an end already past, and an origin that is not https', () => {
    expect(practiceProblems({ ...good, PRACTICE_KEY_SHA256: 'abc' }, at)).toHaveLength(1);
    expect(practiceProblems({ ...good, PRACTICE_ENDS_AT: '2026-12-07T19:59:59Z' }, at)).toHaveLength(1);
    for (const PRACTICE_ORIGIN of ['http://practice.example', 'https://practice.example/', 'practice.example', '']) {
      expect(practiceProblems({ ...good, PRACTICE_ORIGIN }, at)).toHaveLength(1);
    }
  });
});
