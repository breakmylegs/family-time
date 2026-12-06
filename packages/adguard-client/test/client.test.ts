// What the client makes of answers that are not the ones asked for (ADR 0031).
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdGuard, AdGuardError, AdGuardNotSetUpError } from '../src/index.js';

let server: Server;
let baseUrl: string;
let answer: (path: string) => { status: number; headers?: Record<string, string>; body: string };

beforeAll(async () => {
  server = createServer((req, res) => {
    const a = answer(req.url ?? '/');
    res.writeHead(a.status, a.headers ?? {});
    res.end(a.body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const client = () => new AdGuard({ baseUrl, username: 'familytime', password: 'not-real', timeoutMs: 5_000 });

describe('the AdGuard client', () => {
  it('names a redirect to the install page, relative or not, as not set up, without following it', async () => {
    let calls = 0;
    for (const location of ['install.html', '/control/install.html', '/install.html']) {
      answer = () => {
        calls++;
        return { status: 302, headers: { location, 'content-type': 'text/html' }, body: '<a href="install.html">Found</a>.' };
      };
      calls = 0;
      await expect(client().status()).rejects.toBeInstanceOf(AdGuardNotSetUpError);
      expect(calls).toBe(1);
    }
  });

  it('never passes a web page off as the answer to a read', async () => {
    answer = () => ({ status: 200, headers: { 'content-type': 'text/html' }, body: '<!doctype html><title>Setup AdGuard Home</title>' });
    const err = await client().status().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdGuardError);
    expect(err).not.toBeInstanceOf(AdGuardNotSetUpError);
    expect((err as Error).message).toMatch(/not JSON/);
  });

  it('still takes "OK" as the answer to a write', async () => {
    answer = () => ({ status: 200, headers: { 'content-type': 'text/plain' }, body: 'OK' });
    await expect(client().setRules([])).resolves.toBe('OK');
  });

  it('calls any other redirect an error, not "not set up"', async () => {
    answer = () => ({ status: 301, headers: { location: 'https://adguard.home.example/control/status' }, body: '' });
    const err = await client().status().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdGuardError);
    expect(err).not.toBeInstanceOf(AdGuardNotSetUpError);
    expect((err as AdGuardError).status).toBe(301);
  });
});
