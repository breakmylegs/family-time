// The behaviours the control service depends on. Here they run against the fake AdGuard; in the
// deploy's test project they run against the real v0.107.79 container (ADGUARD_URL set). If the
// two ever disagree, the server run fails and the fake gets fixed.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdGuard, AdGuardError, AdGuardNotSetUpError, BEGIN, desiredClient, END, matches, newClient, withOurRules } from '../src/index.js';
import { FakeAdGuard } from '../src/fake.js';

const REAL = process.env.ADGUARD_URL;
// These tests write clients and rules: only ever against the test project's throwaway AdGuard,
// never the household's own, however they are started (ADR 0022).
if (REAL && (REAL !== 'http://adguard:3000' || process.env.ADGUARD_CONTRACT_TARGET !== 'throwaway')) {
  throw new Error(`The AdGuard contract tests run only against the test project's throwaway AdGuard at http://adguard:3000, never ${REAL}.`);
}
const USER = process.env.ADGUARD_USER ?? 'familytime';
const PASS = process.env.ADGUARD_PASSWORD ?? 'contract-test-password';

let fake: FakeAdGuard | undefined;
let ag: AdGuard;
let baseUrl: string;
let statusBeforeSetup: unknown;

beforeAll(async () => {
  if (REAL) baseUrl = REAL;
  else {
    fake = new FakeAdGuard({ configured: false });
    baseUrl = await fake.start();
  }
  // A fresh container takes a moment to listen. Wait for it, up to 60 seconds.
  const setup = new AdGuard({ baseUrl, username: USER, password: PASS, timeoutMs: 2_000 });
  for (let i = 0; i < 60; i++) {
    try {
      await fetch(new URL('/', baseUrl), { signal: AbortSignal.timeout(2_000), redirect: 'manual' });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
  // A fresh AdGuard starts in its install wizard. Before setting it up: what does a call make of it?
  // (ADR 0031: the real one redirects to a relative install.html that loops.)
  statusBeforeSetup = await setup.status().then(
    (s) => s,
    (err: unknown) => err,
  );
  // Configure it the way ft.sh adguard-setup does.
  try {
    await setup.installAddresses();
    await setup.configure({ web: { ip: '0.0.0.0', port: 3000 }, dns: { ip: '0.0.0.0', port: 53 }, username: USER, password: PASS });
  } catch {
    // Already configured.
  }
  ag = new AdGuard({ baseUrl, username: USER, password: PASS });
});

afterAll(async () => {
  await fake?.stop();
});

const name = `ft-contract${Date.now().toString(36).slice(-6)}`;

describe(`AdGuard contract (${REAL ? 'real container' : 'fake'})`, () => {
  it('before its first-time setup, answers every call with its install page, which the client names (ADR 0031)', () => {
    expect(statusBeforeSetup).toBeInstanceOf(AdGuardNotSetUpError);
    expect(statusBeforeSetup).toBeInstanceOf(AdGuardError);
  });

  it('answers status once configured, and refuses wrong credentials', async () => {
    expect((await ag.status()).running).toBe(true);
    const wrong = new AdGuard({ baseUrl, username: USER, password: 'wrong' });
    await expect(wrong.status()).rejects.toThrow();
  });

  it('lists YouTube and Roblox among the built-in services, with their domains', async () => {
    const all = await ag.blockedServices();
    for (const id of ['youtube', 'roblox']) {
      const s = all.find((x) => x.id === id);
      expect(s, id).toBeDefined();
      expect(s!.rules.length).toBeGreaterThan(0);
    }
  });

  it('adds a client and reads it back', async () => {
    await ag.addClient(newClient(name, ['192.0.2.10'], [], 'Europe/London'));
    const c = await ag.findClient(name);
    expect(c?.ids).toEqual(['192.0.2.10']);
  });

  it('replaces the whole client on update: what we send is what it holds', async () => {
    const current = (await ag.findClient(name))!;
    const wanted = desiredClient(current, ['youtube', 'roblox'], 'Europe/London');
    await ag.updateClient(name, wanted);
    const after = await ag.findClient(name);
    expect(matches(after, wanted)).toBe(true);
    expect([...(after!.blocked_services ?? [])].sort()).toEqual(['roblox', 'youtube']);
    expect(after!.use_global_blocked_services).toBe(false);
  });

  it('unblocks by sending the same client with an empty list', async () => {
    const current = (await ag.findClient(name))!;
    await ag.updateClient(name, desiredClient(current, [], 'Europe/London'));
    expect((await ag.findClient(name))!.blocked_services ?? []).toEqual([]);
  });

  it('refuses to update a client that does not exist', async () => {
    await expect(ag.updateClient('ft-nobody', newClient('ft-nobody', ['192.0.2.99'], [], 'Europe/London'))).rejects.toThrow(/400/);
  });

  it('replaces every user rule on set_rules, so ours must be merged in', async () => {
    const before = await ag.userRules();
    const mine = withOurRules([...before, '||contract-other.example^'], [`||contract.example^$client='${name}'`]);
    await ag.setRules(mine);
    const after = await ag.userRules();
    expect(after).toEqual(mine);
    expect(after).toContain(BEGIN);
    expect(after).toContain(END);
    expect(after).toContain('||contract-other.example^');
    await ag.setRules(before);
  });

  it('says when an allow rule lets a name through for a client, which the reconciler reports', async () => {
    const before = await ag.userRules();
    await ag.setRules([...before, '@@||contract-allowed.example^', '||contract-blocked.example^']);
    // 192.0.2.10 is the contract client above: check_host answers for it.
    expect((await ag.checkHost('contract-allowed.example', '192.0.2.10')).reason).toBe('NotFilteredWhiteList');
    expect((await ag.checkHost('www.contract-allowed.example', '192.0.2.10')).reason).toBe('NotFilteredWhiteList');
    expect((await ag.checkHost('contract-blocked.example', '192.0.2.10')).reason).not.toBe('NotFilteredWhiteList');
    await ag.setRules(before);
  });

  it('serves the query log newest first, in the shape we read', async () => {
    const log = await ag.querylog({ limit: 10 });
    expect(Array.isArray(log.data)).toBe(true);
    expect(typeof log.oldest).toBe('string');
    for (let i = 1; i < log.data.length; i++) expect(log.data[i - 1]!.time >= log.data[i]!.time).toBe(true);
  });
});
