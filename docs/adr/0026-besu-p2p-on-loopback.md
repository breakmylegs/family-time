# ADR 0026: Besu's P2P listens on loopback, because a QBFT validator with P2P off never makes a block

Status: proposed, 30 November 2026.

## Context

The deploy gate on the pilot server failed in the ledger's real-chain tests (`packages/ledger/test/besu.chain.pg.test.ts`): the test project's single-validator Besu (`deploy/compose.test.yml`, `hyperledger/besu:26.10.2`, `BLOCK_SECONDS=1`) answered `eth_blockNumber`, but the contract deploy waited out viem's 120 s receipt timeout. The test's `beforeAll` only checked that the RPC answered HTTP 200, so it sent the deploy to a node still at block 0.

ADRs 0024 and 0025 had raised timeouts and cut test concurrency on the same slow server, so the first suspicion was CPU. It was not.

### What was checked

The laptop cannot run containers, so Besu 26.10.2 was run natively from its release zip (SHA-256 checked), with Temurin 25, the genesis written exactly as `start.sh` writes it, and `start.sh`'s flags. `eth_blockNumber` was polled once a second.

| Run | Flags beyond `start.sh`'s | Result |
|---|---|---|
| 1 | none, no CPU cap | RPC answered at 39.6 s; block 0 for the rest of 180 s |
| 2 | none, DEBUG logging | nothing logged after `Ethereum main loop is up` for the rest of the run |
| 3 | `--sync-min-peers=0` | block 0 for 180 s |
| 4 | `--p2p-enabled=true --p2p-host=127.0.0.1 --p2p-interface=127.0.0.1 --discovery-enabled=false --max-peers=0` | first block 0.4 s after `Ethereum main loop is up`, then 0.99 blocks a second (194 blocks) |

Ruled out:

- **Key and validator mismatch.** `besu public-key export-address` gives `0x7c61066ea65bcc38f65c1cb7e7bf4eac56bcc880` for the throwaway key, with or without `--data-path`. `besu rlp decode --type=QBFT_EXTRA_DATA` of the genesis extraData gives `[0x7c61066ea65bcc38f65c1cb7e7bf4eac56bcc880]`, and run 4's log reports `DefaultP2PNetwork | Node address 0x7c61066ea65bcc38f65c1cb7e7bf4eac56bcc880`.
- **Minimum peers.** Run 3's banner shows `Sync min peers: 0` and nothing changed.
- **CPU and round timeouts.** Run 1 had 14 cores to itself, and no round-change or timer lines appear, because no QBFT round ever started.

### The cause

From runs 1 to 3 (P2P off), the INFO log ends:

```
BesuControllerBuilder | QBFT is configured, creating initial sync for BFT
BFTPivotSelectorFromPeers | Creating pivot block selector for BFT node
...
Runner | Starting Ethereum main loop ...
NetworkRunner | Starting Network.
Runner | Ethereum main loop is up.
```

and never shows `DefaultSynchronizer | Starting synchronizer.` In run 4 (P2P on loopback) the same place reads:

```
DefaultSynchronizer | Starting synchronizer.
TransactionPoolFactory | Enabling transaction handling following initial sync
BftMiningCoordinator | Starting BFT mining coordinator following initial sync
FullSyncDownloader | Starting full sync.
Runner | Ethereum main loop is up.
QbftBesuControllerBuilder | Produced #1  (0fada.....2a966)|    0 tx | ...
```

The 26.10.2 classes, read with `javap`, show why:

- `Runner.startEthereumMainLoop` calls `miningCoordinator.subscribe()`, then `synchronizer.start()` **only if `P2PNetwork.isP2pEnabled()`**, then `miningCoordinator.start()`.
- `BftMiningCoordinator` is built in state `UNINITIALIZED`. `start()` acts only from `IDLE` or `STOPPED`. Only `enable()` moves it out of `UNINITIALIZED`, and `enable()` is called only from its sync listeners (`onInitialSyncCompleted`, "Starting BFT mining coordinator following initial sync", and the sync-status listener). This is Besu's "pause BFT block production while syncing" (24.10.0, #7657) and later coordinator lifecycle changes (26.8 and 26.9).
- With P2P off the synchronizer never starts, so neither listener fires, `enable()` is never called, and `start()` does nothing. With P2P on, `DefaultSynchronizer.start()` in full sync marks the initial sync phase done at once, which fires `onInitialSyncCompleted`.

So a lone validator with `--p2p-enabled=false` on Besu 26.10.2 never makes a block, on any hardware. The failure looked like slowness only because the old readiness check passed as soon as the RPC answered.

## Decision

- `deploy/besu/start.sh` runs Besu with P2P enabled but shut in: `--p2p-host=127.0.0.1 --p2p-interface=127.0.0.1 --discovery-enabled=false --max-peers=0`. It listens on the container's own loopback, which no other container or host can reach, Compose publishes no P2P port, discovery is off, and no peer may connect. The RPC is unchanged (`ETH,NET,WEB3` on the internal network).
- On every start, `start.sh` logs the node's validator address and the genesis validators (decoded with `besu rlp decode --type=QBFT_EXTRA_DATA`). It stops with a clear error if the node key is not one of them, rather than run a chain that cannot move.
- The real-chain test's `beforeAll` waits for `eth_blockNumber` above 0 (`test/wait-for-block.ts`, up to 180 s). It deploys only after that. Otherwise it fails naming the last answer and the time spent.
- No timeout is raised: the chain is not slow, it was not running.

## Consequences

- The live Besu (the `ledger-besu` profile) uses the same `start.sh`, so it gets the same fix. A fresh live volume would also have stalled at block 0. The genesis is untouched, and an existing genesis in a volume is never rewritten: only start-up flags change, and the check only reads.
- Each start runs two short Besu commands for the check (export the address, decode extraData), which adds a few seconds to the node's start on a slow server.
- Besu logs `Unable to find sync target. Waiting for 5 peers minimum` every 10 s. That is expected with no peers and does not stop block production.
- If a later Besu stops tying block production to the synchronizer, P2P could go back off. The check and the readiness wait would show a regression at once either way.
- Note, 2 December 2026 (ADR 0028): the check now runs its two commands only when the key or the genesis has changed since it last passed, and with a light JVM, so an ordinary restart costs no extra Java start-ups. It is otherwise unchanged and still stops a mismatched key. `start.sh` now changes an existing genesis in one guarded way only: it adds `emptyblockperiodseconds`, keeping the old file.
