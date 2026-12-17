// The viem chain client reads the node's head fresh every time, and reads balances at the block it
// is asked for (ADR 0027). Against a small JSON-RPC stub whose head moves on at every call.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { encodeAbiParameters } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { viemChain } from '../src/index.js';

let server: Server;
let rpcUrl: string;
let head = 100;
const calls: { method: string; params: unknown[] }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: unknown[] };
      calls.push({ method, params });
      const result = method === 'eth_blockNumber' ? `0x${(head++).toString(16)}` : method === 'eth_call' ? encodeAbiParameters([{ type: 'uint256' }], [7n]) : null;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe('the viem chain client', () => {
  const chain = () => viemChain({ rpcUrl, chainId: 4242, privateKey: generatePrivateKey(), contract: '0x000000000000000000000000000000000000f00d' });

  it('asks the node for the head every time, never an old answer', async () => {
    const c = chain();
    const first = await c.blockNumber();
    const second = await c.blockNumber();
    expect(second).toBe(first + 1);
  });

  it('reads a balance at the block it is given', async () => {
    calls.length = 0;
    expect(await chain().balanceOf('0x1111111111111111111111111111111111111111', 1n, 255)).toBe(7n);
    const call = calls.find((x) => x.method === 'eth_call')!;
    expect(call.params[1]).toBe('0xff');
  });
});
