# ADR 0034: Restore into a deployed stack, confirm without a terminal, and show the kiosk address people open

Status: proposed, 8 December 2026.

## Context

Family time moved to a new server, an arm64 cloud VM. It is reached from home over a VPN through the household's own reverse proxy. Its AdGuard stays on home hardware. The move followed `docs/setup/backup.md`, "A new server", and showed three faults.

1. **`restore.sh --live` failed on a freshly deployed stack.** pg_restore stopped with:
   ```
   ERROR: cannot drop inherited constraint "job_common_pkey" of relation "job_common"
   ```
   The worker makes pg-boss's list-partitioned `pgboss.job` table, and its `job_common` partition, at its first start. `pg_restore --clean` drops objects one at a time, the partition's inherited primary key among them, which Postgres refuses. The drill passed only because it restores into an empty database. The workaround on the server was to stop the app, then drop and recreate the new, empty database by hand.
2. **`--live` needed a real terminal.** An answer piped in ahead of time was read by the drill's `docker compose exec` calls, which pass on standard input, so it never reached the prompt.
3. **The kiosk address shown in Settings was the publish address.** `LAN_IP` is where the kiosk is published, here the VM's VPN address. The tablets open the reverse proxy's LAN address instead.

## Decision

### 1. Restore into a database of its own, then swap it in

With the api and worker stopped, `--live` does these steps in order (`scripts/lib/backup-lib.sh`):
1. Make a fresh `family_time_restoring`.
2. Restore the dump into it as one transaction (`restore_into_new`).
3. Run the same checks as the drill on it (`check_db`).
4. Swap it in (`swap_in`). Any connection to the live database is ended, then the live one is renamed to `family_time_replaced`, then the restored one takes the name `family_time`.
5. Drop `family_time_replaced`.

Nothing is ever dropped in place, so pg-boss's tables cannot get in the way. If the restore, its check or the swap fails, `family_time_restoring` is removed and the live database is left exactly as it was. A swap that fails half way renames the old database back. The copy of the live database in `backups/pre-restore/` is still made first.

**Tested twice:**
- **`scripts/test/verify-ops.sh`** checks the order of calls and each way it can fail, with the fake docker.
- **`scripts/test/restore-into-deployed.sh`** runs on real Postgres 18 with the real `pg_dump` and `pg_restore`. It runs in the test project's `restore-test` service, from the Postgres image, after the other real-Postgres tests in `update.sh`.
  - It builds a target the way a deployed stack has it: pg-boss's partitioned job table, with rows.
  - It first shows the old `--clean` restore fails on that target with the server's exact error, and changes nothing.
  - It then shows the new path works, with a connection still open to the live database.
  - It shows that a broken backup leaves the live database alone.

### 2. `--confirm "restore live"`, and no stray reads of standard input

- **`--live --confirm "restore live"`** gives the answer up front, for automation. It must be the same words a person types. Anything else is refused.
- **Without `--confirm` and without a terminal,** it still refuses, and now says how to give the answer.
- **Standard input:** every compose call in `restore.sh` that doesn't need it reads `/dev/null`. That covers the drill's calls, the checks, `pg_dump` and `stop`. A test pipes an answer in and shows the drill never reads it.

### 3. The address people open, apart from the publish address

- **`KIOSK_PUBLIC_URL`** in `deploy/.state/network.env` is the address people open. **`PRACTICE_KIOSK_PUBLIC_URL`** in `deploy/.state/practice.env` is the same for the practice kiosk. Each is a plain `http://host[:port]` address, and each is optional.
- **`LAN_IP` stays the publish address.**
- **Shown and answered:** Settings shows the public address when one is set. The kiosk answers to both hosts, so the proxy may pass on either `Host`. Without a public address nothing changes.
- **Where the logic lives:** `apps/api/src/kiosk/address.ts` decides both, for the api and the practice server alike.
- **Restoring the keys:** `restore.sh --keys` now accepts the new lines, `KIOSK_HOST_PORT` and `practice.env`, so a new server gets them back.

## Consequences

- **A live restore briefly needs room for two copies of the database.** A household's database is tens of megabytes.
- **The deploy's real-Postgres stage runs one more short container.**
- **The proxy may keep sending the publish address as the `Host`, or switch to the public one.** Both work.
