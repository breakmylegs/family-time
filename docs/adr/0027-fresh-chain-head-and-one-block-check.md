# ADR 0027: The chain client reads a fresh head, and the chain check reads everything at one block

Status: proposed, 1 December 2026.

## Context

With ADR 0026 the test project's Besu made blocks, and the ledger's real-chain tests (`packages/ledger/test/besu.chain.pg.test.ts`) got further. Then 9 of the 13 failed at `checkAgainstChain`, with errors like:

- "Entry N (...) is in Postgres but not on the chain."
- "A child's balances on the contract (390/0/0) are not what its events add up to (0/0/0)."

The writes had landed: the contract held 390 minutes. Only reading the events back came up short.

### What was checked

On the laptop, Besu 26.10.2 ran natively through the real `deploy/besu/start.sh` (1-second blocks, P2P shut in as in ADR 0026). A 51-byte contract, assembled by hand, emits a log shaped exactly like `AllowanceAllocated`: the same topic, `ref` and `child` as topics, and `mins` and `at` as data. The real contract is built only by Foundry in the image.

- **Besu's logs are fine.** Five transactions in one block (58) gave five receipts with a log each, and a non-zero `logsBloom` in the header. `eth_getLogs` by block hash, by range, with and without the ten-topic OR-list, and from `earliest` to `latest` returned all five. The repo's own `viemChain().events()` decoded all five, with the right `ref`, `child` and minutes.
- **Logs are visible as soon as receipts are.** In 20 transactions, `eth_getLogs` for a receipt's block found the log on the first ask every time.
- **The head was stale.** In that same run, `viemChain().blockNumber()` answered **273** when the receipt said block **275**. It held 273 for four transactions, jumped to 279, held again, then jumped to 284.

### The cause

viem caches `eth_blockNumber` for `cacheTime`. Our `defineChain` gives no `blockTime`, so viem takes 12 s and sets `pollingInterval` and `cacheTime` to 4,000 ms (`clients/createClient.js` in viem 2.57.13). So `blockNumber()` can be up to 4 s old.

`drain()` ends as soon as the signer has seen every receipt (`getTransactionReceipt` is never cached) and marked the entries mined. `checkAgainstChain` then:

1. read events only up to the stale `latest`, missing the newest blocks, which hold the entries just mined. Those entries were not "waiting" (the signer had marked them mined), so each was "in Postgres but not on the chain".
2. read balances at the real head, so the contract showed 390 while the events summed to 0.

How many blocks it missed depended on timing, which is why some tests passed and others failed. Reproduced on the native Besu through `viemChain` exactly as the check uses it, with the head read on every drain round, then a send, then a wait for the receipt, then `blockNumber()` and `events()`. With the cache, 8 of 10 mined logs were missing from the read; the check's `latest` trailed the receipt's block by 1 to 4. Without the cache, 0 of 10 were missing, and `latest` equalled the receipt's block every time.

The live chain has 5-second blocks, so the nightly check could hit the same race when an entry was mined in the last few seconds, and alert the owner falsely.

## Decision

- `viemChain` makes its public client with `cacheTime: 0`, so `blockNumber()` asks the node every time. One small request per indexer pass costs nothing.
- `checkAgainstChain` checks everything as of the one block it read:
  - events up to `latest`;
  - balances read at `latest` (`balanceOf(child, id, atBlock)`, an `eth_call` at that block; Besu's Bonsai storage keeps recent state);
  - an entry whose transaction was mined after `latest` counts as on its way, like one not yet sent.
  
  Every entry mined up to that block must be on the chain with the same child, amounts and time. Every event must have its entry, and every child's balances must equal its events. Nothing is weaker: the race now has no window rather than a smaller one.
- On any problem, `checkAgainstChain` adds `diagnostics`:
  - the contract address, the deploy block, `latest` and how many entry events were read;
  - the raw `eth_getLogs` that `events()` sends (range, address, the topic list), and two looser asks (no topics, and `earliest` to `latest`), each with how many logs came back and the first one's block and topic.
  
  The real-chain test prints them before asserting, and `./scripts/ft.sh ledger-check` prints them after the problems.
- The fake chain answers `balanceOf` at a block from its own events up to that block.

## Consequences

- Tests: `test/viem-fresh-head.test.ts`, against a small JSON-RPC stub whose head moves on, fails if the cache comes back. `besu.test.ts` "checks as of one block" fails if balances are read at the head ("390/0/0 ... 420/0/0"), or if an entry mined after the block is not counted as on its way ("Entry 2 (spend) is in Postgres but not on the chain").
- The check's `waiting` count now includes entries mined in the few seconds after the block it read. `drain()` in the test still requires `waiting` to be 0, which holds because the head is fresh.
- If a node ever pruned state so far that a balance at `latest` could not be read, the check would fail with that error, not pass. On Besu's defaults that cannot happen for the current head.
