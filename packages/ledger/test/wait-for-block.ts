// Waits until a node has made a block after genesis (ADR 0026). An RPC that answers is not enough:
// a QBFT validator whose block production never started still answers eth_blockNumber with 0, and a
// deploy sent to it waits out viem's receipt timeout with no hint of why.

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

export interface WaitOptions {
  timeoutMs?: number;
  intervalMs?: number;
  fetch?: Fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Resolves with the block number once it is above 0; throws naming the last answer and the time spent. */
export async function waitForFirstBlock(rpcUrl: string, options: WaitOptions = {}): Promise<number> {
  const { timeoutMs = 180_000, intervalMs = 1000 } = options;
  const doFetch = options.fetch ?? (globalThis.fetch as unknown as Fetch);
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const start = now();
  let last: string;
  for (;;) {
    try {
      const res = await doFetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }) });
      if (!res.ok) last = 'an HTTP error';
      else {
        const body = (await res.json()) as { result?: unknown };
        if (typeof body.result === 'string' && /^0x[0-9a-f]+$/i.test(body.result)) {
          const n = Number.parseInt(body.result, 16);
          if (n > 0) return n;
          last = `block ${n}`;
        } else last = 'an answer with no block number';
      }
    } catch (e) {
      last = `no answer (${e instanceof Error ? e.message : String(e)})`;
    }
    const elapsed = now() - start;
    if (elapsed >= timeoutMs) {
      throw new Error(`Besu made no block after genesis in ${Math.round(elapsed / 1000)} s; the last eth_blockNumber was ${last}. Check the node's log for "Starting BFT mining coordinator" (ADR 0026).`);
    }
    await sleep(intervalMs);
  }
}
