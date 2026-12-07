# ADR 0032: Measure the live server first, then trim one change at a time

Status: proposed, 7 December 2026.

## Context

Family time is live on a two-core VM. That VM is on a host with 16 GB, which eleven guests share. The host is under memory pressure: on 7 December about 2 GB went back into swap within 20 minutes of being cleared. The owner's figures for the VM, from the hypervisor:

| | Figure |
|---|---|
| CPU, 24 h average | 22% of one core |
| CPU, 24 h peak | 158% |
| CPU, 7-day average | 28% |
| Memory now | 1.76 GB |
| Memory, 24 h average | 1.90 GB |
| Memory, 7-day average | 2.05 GB |
| A deploy on 3 December, average | CPU 115%, memory 2.76 GB |
| A deploy on 3 December, peak | CPU 311%, memory 5.16 GB |

The targets are:
- idle CPU under 3% of one core;
- under 1 GB in normal use;
- no peak over 1.5 GB outside a deploy;
- a VM memory size the owner can lower to with confidence.

No feature or behaviour may be lost.

ADR 0028 already made the stack lighter. Its idle figures were estimates, and the 22% average is far above its estimate of 1 to 4%. The hypervisor's figures also count page cache and any deploy in the period. So the first step is to measure inside the VM, per container and per process, before changing more.

## Decision

### 1. A baseline that costs nothing to take

`./scripts/measure.sh --baseline 600 --label idle` (and `--label burst` during normal use) reads the kernel's own counters every 5 seconds. It reads them directly (cgroup v2 `cpu.stat`, `memory.current`, `memory.stat`, `memory.peak` and `io.stat`, and `/proc`), not through `docker stats`, which makes dockerd do work of its own.

It reports:
- **Each container, plus `docker.service` and `containerd.service`:**
  - memory now and its peak during the run;
  - anon (RSS), page cache, and the container's lifetime peak;
  - CPU average and peak in % of one core;
  - disk writes.
- **Each process inside them**, with its RSS and CPU.
- **The host:**
  - used memory (total less available) now and at its peak;
  - page cache and swap;
  - CPU average and peak;
  - disk writes;
  - its 15 busiest processes outside the containers.
- **Timers and polling:**
  - every health check's interval and command;
  - Postgres's transactions, WAL and rows written per table, per minute;
  - pg-boss jobs made, by queue.
- **AdGuard's DNS cache, query log and statistics retention, and filter lists** (with their rule counts), as the worker sees them. These are read only.

Each set of readings is timed from the moment it was taken. The process list and Postgres take a moment to read, and that time must not count as CPU the containers used. The report is saved as a Markdown table under `.deploy/measure/`.

### 2. A deploy runs one build task per CPU

`turbo run build` and `typecheck` ran turbo's default of 10 tasks at once, in the image build and in the gate. On two cores that means up to a dozen `tsc` processes side by side, each holding a few hundred MB. They finish no sooner than two at a time would, because two cores can only run two at once. Below 8 CPUs, the gate and the Dockerfile now run one task per CPU. The tests already ran one package at a time (ADR 0025).

**Expected effect (an estimate until `measure.sh --watch` runs beside a deploy):**
- the deploy's peak memory falls by about 1.5 to 2.5 GB;
- the deploy takes the same time or less, because nothing has to swap.

### 3. The api's health check is bash, not Node

The check asked `/readyz` every 30 seconds by starting a new Node process. It now asks over bash's `/dev/tcp`, the same request, and still passes on any 2xx. `apps/api/test/healthcheck.test.ts` runs the exact command from `compose.yml` against a server answering 200, 204, 302, 404, 500 and 503, and against a closed port.

**Expected effect:**
- about 0.5 to 1% of one core less on that CPU;
- no 40 MB process twice a minute.

### Kept for after the baseline, because their value depends on what it shows

- **The Besu ledger's 5-second pass:** skip RPC calls when nothing is queued or waiting. This only matters if `LEDGER_ADAPTER=besu` is live.
- **The kiosk's 15-second refresh:** pause it while the page is hidden. It refreshes again as soon as the page is visible.
- **The worker's change notice after every reconcile and usage read:** send it only when something changed.
- **Node:** a smaller young generation (`--max-semi-space-size`).
- **Besu:** a smaller heap, and a heap that shrinks when idle.
- **AdGuard:** query log and statistics retention and the DNS cache size. This changes only what AdGuard keeps, never what it blocks.
- **Postgres's health check:** less often, with a fast check at start-up.

### Not changed, with reasons

- **The api and the worker stay two processes.** The api faces the internet and holds no AdGuard password (ADR 0022). Merging them would save perhaps 50 MB and undo that separation.
- **AdGuard's filter lists stay as the owner set them.** Removing lists would change what is blocked.
- **The worker's heartbeat still goes through pg-boss.** Readiness relies on it to prove the queue moves (ADR 0011).

## Consequences

- **The owner runs the baselines and the deploys,** outside 08:00 to 18:00 on work days. Each change is its own commit, so each can be deployed and measured on its own, and dropped if the numbers do not improve.
- **The VM's memory figure** comes from the idle, burst and deploy-peak numbers, not from estimates.
