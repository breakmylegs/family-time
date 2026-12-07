// The api's Docker health check (ADR 0032): bash over /dev/tcp asks /readyz, as the Node one did,
// and passes on a 2xx only. This runs the exact command from deploy/compose.yml, with only its port
// changed to the test server's.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const compose = readFileSync(fileURLToPath(new URL('../../../deploy/compose.yml', import.meta.url)), 'utf8');
// The api service's block, up to the next service.
const api = compose.slice(compose.indexOf('\n  api:\n'), compose.indexOf('\n  worker:\n'));
const testLine = /\n {6}test: (\[.*\])\n/.exec(api)?.[1];
// A flow sequence of double-quoted strings is JSON. Compose then turns $$ into $.
const test = (JSON.parse(testLine ?? '[]') as string[]).map((s) => s.replaceAll('$$', '$'));
const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';

let server: Server;
let port: number;
let status = 200;
const paths: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    paths.push(req.url ?? '');
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end('{"status":"x"}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

// Not spawnSync: the test server answers on this same event loop.
const check = (p = port) =>
  new Promise<number | null>((resolve) => {
    const script = test[3]!.replace('/dev/tcp/127.0.0.1/3000', `/dev/tcp/127.0.0.1/${p}`);
    spawn(bash, ['-c', script], { stdio: 'ignore', timeout: 10_000 }).on('close', (code) => resolve(code));
  });

describe.skipIf(process.platform === 'win32' && !existsSync(bash))("the api's health check", () => {
  it('is bash asking 127.0.0.1:3000 for /readyz, with no Node process', () => {
    expect(test.slice(0, 3)).toEqual(['CMD', 'bash', '-c']);
    expect(test[3]).toContain('/dev/tcp/127.0.0.1/3000');
    expect(test[3]).toContain('GET /readyz HTTP/1.0');
    expect(test.join(' ')).not.toMatch(/\bnode\b/);
  });

  it('passes on a 2xx from /readyz', async () => {
    for (const s of [200, 204]) {
      status = s;
      paths.length = 0;
      expect(await check()).toBe(0);
      expect(paths).toEqual(['/readyz']);
    }
  });

  it('fails when the api is not ready, errs, or is not listening', async () => {
    for (const s of [503, 500, 404, 302]) {
      status = s;
      expect(await check()).not.toBe(0);
    }
    // A port nothing listens on: the one the server had, once closed, is not reusable here, so a
    // fresh server is opened and closed for it.
    const spare = createServer();
    await new Promise<void>((r) => spare.listen(0, '127.0.0.1', r));
    const closed = (spare.address() as AddressInfo).port;
    await new Promise<void>((r) => spare.close(() => r()));
    expect(await check(closed)).not.toBe(0);
  });
});
