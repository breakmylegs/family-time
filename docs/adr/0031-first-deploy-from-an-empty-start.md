# ADR 0031: A first deploy works from an empty database and a fresh AdGuard

Status: proposed, 6 December 2026.

## Context

The homelab deploy of phase-9 on 6 December got further than before: the start-up check (ADR 0030), the gate, the real-Postgres tests and migrate all passed. It then failed twice. Nothing was live.

**Try 1: the snapshot (step 7, exit 16).** A Postgres left running with an empty database (no tables) gave a 904-byte custom-format dump from pg_dump 18. `update.sh` refused anything under 1,024 bytes, on the reasoning that "an empty custom-format dump is still about 1 KB of headers". That holds for pg_dump of earlier versions, not 18, so a first deploy over an empty running database always failed.

**Try 2: readiness (step 9, exit 23).** The bundled AdGuard v0.107.79 had just been created and was in its first-run mode. The api's `/readyz` never passed within 100 seconds, and the worker logged `adguard_unwell`. Readiness is meant to pass whatever AdGuard says, "not set up yet" included (`apps/api/src/health.ts`).

### What a first-run AdGuard actually answers

Proven against the real AdGuard Home v0.107.79 for Windows, from its release zip (SHA-256 checked against the release's `checksums.txt`), started with an empty work folder:

- **Not following redirects**, `GET /control/status` answers `302 Found`, `Content-Type: text/html`, `Location: /control/install.html`, body `<a href="/control/install.html">Found</a>.`.
- **Following them**, curl gets the same 302 to `/control/install.html` from `/control/install.html`, again and again, and stops at its limit ("Maximum (50) redirects followed", exit 47).
- **`GET /control/install/get_addresses`** answers `200` with JSON, `"version":"v0.107.79"` among it, without credentials.
- **The repo's own client**, on Node's fetch, threw `TypeError: fetch failed`, caused by `redirect count exceeded`. That is not an `AdGuardError`.

AdGuard's source says why (`internal/home/control.go`, `postInstallHandler`, v0.107.79):
- In first-run mode, every path that does not start with `/install.` or `/assets/` gets `http.Redirect(w, r, "install.html", http.StatusFound)`.
- That location is relative, so Go resolves it against the request's folder: `/control/status` goes to `/control/install.html`.
- That path does not start with `/install.`, so it redirects to itself, forever.

So the cause was the redirect loop (candidate (a)). The worker's `adguardAnswered` counts a resolved call or an `AdGuardError` as an answer; a `TypeError` is neither. So `recordAdguardSeen` never ran, readiness never saw AdGuard, and `adguardProblem` caught the error as "isn't answering".

A second fault (candidate (b)) was real too, though not the one that failed here:
- `recordAdguardSeen` and `recordChainSeen` were plain UPDATEs of the heartbeat row, which only the heartbeat job creates.
- Since ADR 0028 the worker's first heartbeat and first reconcile start together on NOTIFY, in either order.
- On an empty database, an answer recorded first was written to no row and lost until the next reconcile, a minute later.

### Why the tests missed both

- **The snapshot**: the deploy scenarios' fake `pg_dump` always gave 4 KB, and no case ran a first deploy over an empty running database.
- **AdGuard**: the fake AdGuard's install mode answered `302` with no `Location`. `fetch` cannot follow that, so it returned the 302, which became an `AdGuardError`, which counted as an answer.
- **The real one**: the test project's AdGuard is set up by the contract tests first thing, so no real test ever saw install mode.

## Decision

1. **The pre-deploy snapshot is judged by what it holds, not its size.**
   - `pg_dump` must succeed.
   - `pg_restore --list` must read the dump back, as `backup.sh` already does; a truncated or garbled dump fails there, whatever its size.
   - The dump must list at least as many tables as the live database has, counted from `pg_tables`.
   
   An empty database's 904-byte dump passes. So does the server's state now: schema 0017 and no rows. `backup.sh` keeps its checks: it reads every dump back and requires data entries for the family's core tables, which any migrated database has, and its 1 KB floor cannot bite once they exist.
2. **The AdGuard client never follows redirects** (`redirect: 'manual'`).
   - A redirect to `install.html`, relative or not, throws `AdGuardNotSetUpError`, a kind of `AdGuardError`. So "not set up" is an answer, detected explicitly and not by accident.
   - Any other redirect is an `AdGuardError` with its status.
   - A read whose answer is not JSON (a web page, say) is an `AdGuardError`, never passed off as the data. A write may still answer "OK".
   - The fetch that trusts a self-signed certificate now passes the `Location` header on, so install mode is recognised behind https too.
3. **The worker** counts install mode as AdGuard answering, so readiness passes on a first deploy. `adguardProblem` says "The blocking service isn't set up yet. Run ./scripts/ft.sh adguard-setup --yes on the server.", not "stopped".
4. **The early seen-at times survive.** `recordAdguardSeen` and `recordChainSeen` create the heartbeat row if it is not there yet, with a beat from 1970. So the answer is kept, and readiness still calls the heartbeat stale until a real beat is written.
5. **The bundled AdGuard is not set up automatically** by `init.sh` or `update.sh`:
   - `adguard-setup` needs the household, which a first deploy does not have until the owner is made.
   - Setting up the bundled AdGuard starts it answering DNS on the server's LAN address. Anything touching the home network's DNS is the owner's decision (CLAUDE.md), so it stays a deliberate `./scripts/ft.sh adguard-setup --yes`, as `docs/setup/server.md` says.
   - What changes is that the stack now comes up healthy before that step, and says plainly that it is waiting for it.
6. **Tests that would have caught both**:
   - **The fake AdGuard** answers install mode as the real one does: `302 Found` to the relative `install.html`, resolved against the request's folder, so it loops. It also serves its install page and assets, and `get_addresses` with the version.
   - **The contract tests**, against the fake here and the real container on the server, assert that `status()` before setup is `AdGuardNotSetUpError`.
   - **`client.test.ts`**: a redirect to the install page, relative or absolute, is named as not set up after one request. A web page in answer to a read is an error. A write's "OK" still stands. Any other redirect is an error, not "not set up".
   - **The worker's `adguard-install.test.ts`** (PGlite, the fake in install mode) runs a first deploy: an empty database, the worker starting against a never-set-up AdGuard. It asserts what `/readyz` asks: a fresh heartbeat, and an AdGuard answer within three minutes. It also checks the "isn't set up yet" sentence.
   - **On the server**, `adguard-install.pg.test.ts` does the same with real Postgres (a database of its own, empty and migrated) and a real AdGuard v0.107.79. That AdGuard is `adguard-fresh`, a second throwaway container in the test project that nothing ever sets up, so it is always in install mode. It also checks the real 302 and `Location` itself.
   - **`db`'s heartbeat test**: a seen-at time recorded before the first beat is kept, and the beat reads as stale until it comes.
   - **The deploy scenarios**:
     - case 5 is now a dump that cannot be read back;
     - case 36 is a first deploy over an empty running database, whose 904-byte dump with 0 tables is kept, and migrate runs;
     - case 37 is a dump missing a table, refused;
     - case 38 is the server's state now, a migrated schema with no rows, which deploys.

## Consequences

- **Next deploy**: it works from the server's state now (the live database at schema 0017 with no rows, the bundled AdGuard fresh), and from a truly empty one.
- **After the first deploy** with the bundled AdGuard, the stack is healthy, and the worker's log, and in time an alert, say AdGuard is not set up yet. Blocking starts once the owner runs `./scripts/ft.sh adguard-setup --yes`.
- **Cost**: the test project runs one more AdGuard container during the deploy, a few tens of MB.
- **If a later AdGuard** answers install mode differently, the server's run of `adguard-install.pg.test.ts` and the contract tests fails and says so, before anything live changes.
