// The real-chain test's readiness wait (ADR 0026), with a fake node and a fake clock.
import { describe, expect, it } from 'vitest';
import { waitForFirstBlock } from './wait-for-block.js';

/** A fake node that answers each call with the next item: a block number, 'down' or 'http-error'. */
function fakeNode(answers: (number | 'down' | 'http-error')[]) {
  let t = 0;
  let calls = 0;
  return {
    calls: () => calls,
    options: {
      timeoutMs: 10_000,
      intervalMs: 1000,
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
      },
      fetch: async () => {
        const a = answers[Math.min(calls++, answers.length - 1)]!;
        if (a === 'down') throw new Error('connect ECONNREFUSED');
        if (a === 'http-error') return { ok: false, json: async () => ({}) };
        return { ok: true, json: async () => ({ jsonrpc: '2.0', id: 1, result: `0x${a.toString(16)}` }) };
      },
    },
  };
}

describe('waitForFirstBlock', () => {
  it('waits through a node that is down, then at block 0, until a block is made', async () => {
    const node = fakeNode(['down', 'http-error', 0, 0, 3]);
    await expect(waitForFirstBlock('http://besu:8545', node.options)).resolves.toBe(3);
    expect(node.calls()).toBe(5);
  });

  it('does not take an answering node at block 0 as ready, and names the block and the time', async () => {
    const node = fakeNode([0]);
    await expect(waitForFirstBlock('http://besu:8545', node.options)).rejects.toThrow('Besu made no block after genesis in 10 s; the last eth_blockNumber was block 0.');
  });

  it('says when the node never answered', async () => {
    const node = fakeNode(['down']);
    await expect(waitForFirstBlock('http://besu:8545', node.options)).rejects.toThrow('the last eth_blockNumber was no answer (connect ECONNREFUSED)');
  });
});
