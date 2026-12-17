# ADR 0028: A lighter stack for a small, always-on server

Status: proposed, 2 December 2026.

## Context

The pilot server is a VM on an old two-core host (an Intel i5-3337U with 16 GB shared by everything). The VM had 4 vCPU and 4 to 5 GB, too much for a service that runs all the time. The aim is the whole stack in about 2 to 2.5 GB at rest, with low idle CPU, and no feature or test lost.

What the code did before this change:

- **Limits added up to more than the target on their own**: Besu `-Xmx2g` in a 3 GB container, Postgres 512 MB, api 384 MB, worker 256 MB, migrate 256 MB, the one-shot `besu-allowlist` `-Xmx256m` in 512 MB, AdGuard 256 MB. No service had a CPU limit.
- **Besu made a block every 5 seconds whatever happened**: 17,280 blocks a day, nearly all empty, each one assembled, imported and written to disk.
- **Besu's launcher always starts Java Flight Recorder.** `bin/besu` in 26.10.2 sets `DEFAULT_JVM_OPTS` to include `"-XX:StartFlightRecording,settings=default.jfc"` and `"-Xlog:jfr*=off"`, so a recording runs for the life of the node, with its buffers, its sampling threads and its disk repository, and nothing reads it. The variable is set inside the script, so neither `JAVA_OPTS` nor `BESU_OPTS` can take it out.
- **The launcher starts Java twice for every command**: once for `java -version`, to read the version, then for the command. `start.sh`'s ADR 0026 check ran two commands on every start, and `allowlist.sh` one on every deploy.
- **RocksDB's defaults are for a public node**: a 128 MiB block cache, four background threads, and every SST file's table cache warmed at start-up. Parallel transaction processing and parallel state-root computation were on, on two cores.
- **The worker polled Postgres about 4.5 times a second**: seven pg-boss queues at every 1 or 2 seconds, although most of their jobs come on 5 s, 30 s or 60 s timers. The api's own pg-boss also ran maintenance and the scheduler, alongside the worker's.
- **The api's health check started a new Node process every 10 seconds**, and Postgres's every 5.
- **Postgres ran on its defaults**: 100 connections, 128 MB shared buffers, parallel query and JIT on.
- **`update.sh` removed old Family time image tags, but never dangling layers or BuildKit's cache**, which grow with every build on the server.

The api already served the parent and kiosk builds itself (ADR 0003), the runtime image already held production dependencies only, and Ollama already started only with the `ai-local` profile. Those stay as they are.

### What Besu 26.10.2 does with an empty-block period

Read from the 26.10.2 jars with `javap`, as for ADR 0026:

- `JsonBftConfigOptions.getEmptyBlockPeriodSeconds` reads the genesis key `emptyblockperiodseconds` in the `qbft` section, default 0 (off). `BftFork` reads the same key, with `block`, in a QBFT `transitions` entry.
- `BlockTimer.resetTimerForEmptyBlock` sets the next proposal time to `min(parent timestamp + emptyblockperiodseconds, now + blockperiodseconds)`. `QbftBlockHeightManager` logs "Block has no transactions but emptyBlockPeriodSeconds did not expired yet" and waits. So the node looks again every block period, a transaction arriving in a quiet stretch is in a block within one block period, and an empty block is made only once the empty period has run out.
- The only classes that read the setting are `BlockTimer`, `QbftBesuControllerBuilder` (its metrics), the config classes and `QbftForksSchedulesFactory`. **No block-header validation rule reads it**, so it decides when this node proposes, never whether a block is valid.

### Measured on a native Besu 26.10.2

These runs use the real `start.sh` and Besu's own Unix launcher. The laptop cannot run containers, so they run under Git Bash.

- **A new chain** (5-second block period, 3,600-second empty period): block 1 came at once, because the genesis is dated 1970 and its empty period was long over. Then no block was made in the 194 seconds sampled, where before this change there would have been about 39.
- **An existing chain**, made by the old `start.sh` with one-second blocks:
  - It reached block 56, with block 0's hash `0x80bb8f69...08cc5`, then was stopped.
  - The new `start.sh`, on the same data, logged "added emptyblockperiodseconds 3600 to the existing genesis" and kept the old file.
  - The validator check ran again, because the genesis had changed, and passed.
  - The node ran through the light launcher.
  - Block 0's hash was unchanged. The chain went on from block 56: one empty block at once (block 56 was 84 minutes old), then nothing for 3.5 minutes, where the old setting would have made about 210.
- **Transactions**: 30 transactions followed, each after a quiet gap of 3 to 5 seconds.
  - Each went into its own next block (blocks 59 to 88, one each), and every block started within about a second of its transaction arriving. All 30 logs were read back.
  - The slowest waits were all import time on the laptop's overloaded disk (`blockImported` up to 9,580 ms, against 150 to 450 ms usually), not the empty-block timer.
- **Memory after that load**: Native Memory Tracking put the JVM's whole committed memory at **191 MB**.
  - Heap: 66 MB committed of the 384 MB maximum, with 34 MB live in the old generation.
  - Metaspace 45 MB, class space 12 MB, code 28 MB, symbols 12 MB, shared classes 15 MB, and 51 threads 4 MB.
  - RocksDB's memory comes on top, outside the JVM's accounts.
- **Idle CPU** was **0.48% of one core** over 129 seconds, with no blocks made.
- **Flight Recorder**: absent from the JVM's command line, and no recording repository was created.
- **Not measured here**: the old settings (a G1 heap free to grow to 2 GB, with Flight Recorder). Their figures below are estimates.

## Decision

### Besu

- **Blocks only for transactions**: `EMPTY_BLOCK_SECONDS` (3,600 live and in the test project) becomes `emptyblockperiodseconds`. `BLOCK_SECONDS` stays at 5 live and 1 in tests, so a transaction is mined within that long. An idle household's chain grows by 24 empty blocks a day, not 17,280.
- **An existing live chain**: on the next start, `start.sh` adds `"emptyblockperiodseconds": 3600, ` after `"qbft": {` in the genesis in the data volume. It is the only change `start.sh` ever makes to an existing genesis, and it is guarded:
  - it happens only when the key is absent and `"qbft": {` appears exactly once;
  - the new file must turn back into the old one byte for byte when the key is taken out again, or nothing changes;
  - the old file is kept as `genesis.json.before-adr-0028`.
  
  A `transitions` entry was the other way. It needs a block number above the chain's head, which `start.sh` cannot know before the node is running, and it would still change the genesis file. Setting the key for the whole chain is safe because no validation rule reads it: every block already made stays valid. The genesis block, and so the chain, is unchanged, because the `config` section is not part of the block.
- **The ADR 0026 check costs nothing once passed.** The answer depends only on the key and the genesis, so `start.sh` keeps it in `validator-check` next to a single SHA-256 over both files, which reveals nothing of the key. A start with the same key and genesis reuses it; any change to either, the genesis edit above included, checks again from scratch, and a failed check removes it. `allowlist.sh` does the same with the signer key and the admin list, and still reminds the owner on every start while the break-glass admin list is in place.
- **Short commands use a light JVM**: `-Xmx64m -XX:+UseSerialGC -XX:TieredStopAtLevel=1`.
- **No Flight Recorder**: `start.sh` runs Besu through a copy of the launcher with only that option removed. The copy sits in a folder of its own that links to the image's `lib` and `plugins`, so the launcher finds its home as before. The copy is used only if the option was there exactly once, is gone from the copy, and the two files differ by exactly its length. If any step fails, the stock launcher runs, so this can never stop the chain from starting.
- **Node settings**:
  - no parallel transaction processing or parallel state roots;
  - RocksDB's cache cut to 16 MiB, with two background threads (so a slow disk's flushes do not hold up the next block), at most 256 open files, and no table-cache warm-up;
  - the transaction pool's per-layer memory capped at 8 MB;
  - no NAT detection or gas-price sampling, and at most 16 RPC connections.
  
  The RocksDB settings are Besu's hidden `X` options. Besu is pinned at 26.10.2, and an option it no longer knows stops start-up loudly rather than misbehaving.
- **The JVM** (`BESU_OPTS`, live and in tests):
  - `-Xms64m -Xmx384m` and the serial collector;
  - caps on metaspace (192 MB), code cache (96 MB) and direct memory (64 MB);
  - `-Xss512k`, and exit on out-of-memory, which restarts the container;
  - `MALLOC_ARENA_MAX=2`, so about 50 threads do not spread native memory over many glibc arenas.
  
  The container limit is 768 MB, down from 3 GB. That covers the whole 384 MB heap, the JVM's other caps and RocksDB, against the 191 MB the JVM was measured to commit.

### Postgres

- **For a household**: `max_connections=40`, 64 MB shared buffers, `work_mem` 4 MB, and no parallel query or JIT.
  - Connections at most: api 13, worker 11, migrate, an `ft.sh` command and a backup's `pg_dump`, so 40 still leaves room.
  - JIT and parallel query only cost memory on two cores with small queries.
- **Waking less**: checkpoints every 15 minutes, and autovacuum every 2 minutes with 2 workers. pg-boss's busy job tables are still vacuumed every few minutes.
- **Limits and checks**: a 256 MB limit and 64 MB of shared memory; `pg_isready` every 10 seconds, not 5.
- **The test project's Postgres**, on a throwaway tmpfs, runs with `fsync`, `synchronous_commit` and `full_page_writes` off.

### The api and the worker

- **Wake on NOTIFY**: the worker's pg-boss turns on `useListenNotify`, and every queue `notify`, including queues that already exist. A job sent by the api or by the worker's own timers wakes it at once, and polling is only a backstop, once a minute.
- **Without the listener**, each queue falls back to its own pace:
  - as fast as before for what a parent waits on: reconcile 2 s, discover 1 s;
  - no faster than its timer for the rest: heartbeat 10 s, alerts 5 s, ledger 5 s, economy and usage 15 s.
- **One pg-boss doing maintenance**: the api's instance only sends, so it runs no maintenance or scheduler.
- **Health checks**: the api's every 30 seconds, not 10, still unhealthy after 90 seconds of misses. `update.sh` already waits up to 180 seconds for the first healthy check.
- **Heap caps**: Node's heap is capped below each container limit: api 160 MB in 256 MB, worker 112 MB in 192 MB, migrate 128 MB in 192 MB. They are set on each service's `command`, not with `NODE_OPTIONS`, so `ft.sh` commands keep Node's defaults.

### Compose and update.sh

- **Every service has memory and CPU limits.** None may use more than one CPU, so one core always stays free on a two-core server.
- **Limits at rest add up to 1.73 GB**: Besu 768 MB, Postgres 256 MB, api 256 MB, worker 192 MB, AdGuard 256 MB. On top of that come the one-shot migrate (192 MB) and `besu-allowlist` (256 MB).
- **Each Besu start clears its own light launcher folder from the start before**, so the folders don't pile up in the container.
- **After a good deploy**, `update.sh` also removes dangling images, and build cache unused for a week. Never volumes, and never a running image.

### Measuring

`scripts/measure.sh` prints, in full:
- the host: CPUs, memory, swap and load, and the Docker and Compose versions;
- every container's limits, its memory, and its CPU averaged over a sample;
- the host's busy and steal time;
- Besu's height, the blocks made during the sample, the genesis's `qbft` settings, whether this ADR's genesis change has run, and the chain's size;
- Postgres's size, connections, settings, largest tables, the ledger contracts ever deployed, and its ledger transactions;
- Docker's disk use.

Each report adds a line to `.deploy/measure/history.tsv`, so later ones give growth per day. `--watch SECONDS` samples every 5 seconds and prints peaks per container and for the host, to run beside `update.sh`.

## Expected effect

**Estimates until the server measures them**. The after column for Besu comes from the native run above; everything else comes from the settings, not from the server:

| | Before | After (estimate) |
|---|---|---|
| Limits, services at rest | 4.4 GB | 1.73 GB |
| Besu, resident | 0.8 to 1.6 GB (a G1 heap free to grow to 2 GB, Flight Recorder, a 128 MiB RocksDB cache) | 0.25 to 0.4 GB (the JVM measured at 191 MB, plus RocksDB) |
| Postgres | 100 to 200 MB | 60 to 120 MB |
| api, worker | 120 to 200, 90 to 140 MB | 100 to 160, 70 to 110 MB |
| AdGuard (bundled) | 60 to 120 MB | the same |
| Whole VM at rest, with the OS and Docker | 2.5 to 3.5 GB | 1.1 to 1.5 GB |
| Idle CPU, the whole stack | 5 to 15% of one core | 1 to 4% of one core (Besu alone measured at 0.5%) |
| Chain growth when idle | 17,280 blocks a day | 24 blocks a day |

**Deploying is the peak, not rest**, and it decides the VM's size:
- the image builds: pnpm install, the TypeScript builds and Foundry;
- the gate inside the test image, one package at a time below 8 CPUs (ADR 0025);
- the real-Postgres project (Postgres, Besu, AdGuard and the tests container), alongside the live stack.

This ADR lightens the test project too: its Besu heap goes from 1 GB to 384 MB, and its Postgres stops syncing to disk. It leaves the tests themselves as they are.

The realistic sizing is **2 vCPU, and 3 GB of RAM with 2 GB of swap**: about 1.5 GB at rest, with room for the deploy peak. `./scripts/measure.sh --watch 5400`, run beside `update.sh`, is what confirms it.

## Consequences

- **A transaction is still mined within 5 seconds.** Readiness only asks that the worker reached the node (`chainSeenAt`), not that blocks arrive. The indexer, `checkAgainstChain` (ADR 0027), the nightly check, `verify.sh` and the backup's Besu stop and start never relied on blocks arriving without transactions.
- **The real-chain tests run on the live chain's empty-block setting.** The "wait for a block above 0" check (ADR 0026) still passes at once, because of block 1.
- **Existing chains change on their next start**, with the old genesis kept. `measure.sh` shows "genesis changed by ADR 0028: yes" and the new `qbft` settings. Whether the server's chain was ever used for live entries shows in its "ledger contracts ever deployed" list.
- **If the Besu image's launcher changes**, Flight Recorder comes back by itself, and `start.sh` says so in its log.
- **If the NOTIFY listener drops**, pg-boss falls back to polling and warns. Reconcile and discover answer as fast as before, and the rest within their own timer's interval.
- **The bundled AdGuard stays.** ADR 0022 made the household's own AdGuard the default.
  - Switching saves AdGuard's 60 to 120 MB and its half a CPU.
  - It needs an AdGuard Home v0.107.79 or later in that series on the home network, with a Family time user, and devices or the router pointed at it rather than at this server.
  - It's done by running `./scripts/init.sh` again and choosing the household's AdGuard. That's the owner's choice, not part of this change.
- **The heap caps are guesses until the server's numbers come in.** If one is too small, its container restarts on out-of-memory and `measure.sh` shows it near its limit. Raise that one setting in `compose.yml`.
