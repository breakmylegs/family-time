# ADR 0035: Settings live in Admin, not in files on the server

Status: proposed, 8 December 2026. Part 1 of 3 built.

## Context

The owner wants no settings in env files. Everything Family time runs with should be set in the app, in a rich but well structured Admin area. Until now the settings lived in a mix of places:
- the state files in `deploy/.state/`: network, AdGuard, ledger, practice and backup settings;
- Compose defaults: `TRUSTED_PROXY_HOPS`, `LOG_LEVEL`;
- the settings table, for a few things only.

This decision changes parts of earlier ones:
- **ADR 0022:** where the worker gets AdGuard's address and user. The password stays out of the api's hands, as before.
- **ADR 0005:** which secrets are files.
- **ADR 0034:** the kiosk addresses, which it put in state files.

## Decision

### What moves to Admin

Everything the owner chooses moves to Admin, in sections:
- **System:** log level, maintenance;
- **Network and addresses:** proxies in front, the site's address;
- **Blocking:** which AdGuard, its address and user, certificate trust, untested versions. The password is sealed so only the worker can read it.
- **Sign-in:** the OpenID Connect client and its secret;
- **Ledger:** Postgres or Besu;
- **AI and connected apps;**
- **Backups:** the two repositories, last night's result;
- **Practice family:** its hostname and kiosk address, start and stop;
- **Kiosks:** the address tablets open, the port.

### How each setting is declared and stored

- **The registry.** Each setting is declared once, in `apps/api/src/admin/registry.ts`, with:
  - its section, label and help text;
  - a check on its value;
  - when a change takes effect: "now", or "at the next update" for anything read at start-up or by Docker.
- **Storage.** Values live in the settings table under `admin.<key>`. Only the owner (`system.manage`) may read or change them, and every change goes in the audit log with its value before and after.
- **No break on update.** Until the owner saves a setting, the value the server was started with still counts. Admin shows it as "From the server's old settings file", so an update changes nothing by itself.

### What Docker needs before the app starts

These are the LAN address, ports, and which optional containers run (bundled AdGuard, Besu, local AI).
- **Edited in Admin, applied at the next update.** `update.sh` reads them from the database through the image's CLI and hands them to Docker in its environment. No file sits in between.
- **The app never gets Docker access.** The api faces the internet, so it never starts containers itself.

### What stays a file, and why

- **Secrets `init.sh` generates:** the database password, the master key, the Besu node key, the ledger signer key and the push keys. The app needs the database password before it can read any setting. The rest are keys, not choices, so nobody should type them in. They stay files (ADR 0005).
- **`deploy/.state/image.env`:** it records what is deployed, and is not a setting.
- **Backup locations:** they move to Admin, but a new server has no database yet. So each night's keys snapshot carries a copy, and `restore.sh --keys` can still find everything on a bare server.

## Delivery

1. **Built:**
   - the registry and the owner-only routes (`GET /api/admin/settings`, `PUT /api/admin/settings/:key`);
   - the Admin screen (Settings, Admin), drawn from the registry;
   - the first settings: the log level (applies now, to both listeners), the address tablets open (applies now: shown with pairing codes and accepted by the kiosk within 15 seconds), and proxies in front (applies at the next update).
2. **Built, the first half:**
   - **`deploy-settings`:** this CLI command in the image prints the deployment values set in Admin, one `NAME=value` line each. Those are the LAN address, the kiosk port, AdGuard's mode, address, user, certificate trust and untested versions, and the practice family's address, kiosk port and kiosk address.
   - **Read once:**
     - `update.sh` and `ft.sh` read them through the version already running, before anything else.
     - Each line is checked again against a fixed pattern (`ADMIN_LINE` in `scripts/lib/deploy-lib.sh`). A line that doesn't match is refused, and only its name is shown.
     - The rest go into `FT_ADMIN_ENV`, in memory only.
   - **Laid over the files, so Admin wins:**
     - `compose()` applies them for `LAN_IP` and `KIOSK_HOST_PORT`.
     - `load_adguard_env` applies them before its own checks, so the bundled AdGuard's fixed address and the certificate's https rule still hold.
     - `practice.sh` applies the practice ones.
   - **No file needed:** with the AdGuard settings in Admin, `adguard.env` is no longer needed, and the same goes for `practice.env`.
   - **The ledger and the optional services:**
     - "Where points and pocket money are kept" (Postgres, or Postgres and the Besu ledger) gives the scripts `LEDGER_ADAPTER` and whether Besu's containers run, together, so they never disagree. "Run AI on this server" switches local AI on or off.
     - `admin_profiles` changes only the profiles Admin set, and leaves any other the files name.
     - `effective_profiles` is what `update.sh` starts and what the nightly backup reads to know whether to copy the Besu chain. The backup now reads Admin too.
   - **AdGuard's password, typed in Admin:**
     - **The key:** the worker's sealing key is derived from the ledger signer key, which only the worker holds and every server has (`packages/db/src/seal.ts`: HKDF-SHA256, then X25519). There is no new file to make.
     - **Sealing:** at start the worker publishes the public half in the settings table. The api seals what the owner types with it (X25519, HKDF, AES-256-GCM), stores only the sealed value, and can never open it again.
     - **Who sees what:** Admin shows only whether one is set. The audit log records only "set". `deploy-settings` prints `ADGUARD_PASSWORD_IN_ADMIN=1` and never the password.
     - **The worker and its commands:** the worker, and `ft.sh adguard-setup` and `services-sync` (which run in it), open it at start. Without one they use `secrets/adguard_password` as before.
     - **If it can't be opened:** a sealed password that can't be opened, because the signer key changed since, is reported, and the file is used. The owner types it again.
     - **`update.sh`:** with the password in Admin, it can't try the login from the server, so it leaves that to the worker and says so. A refused login now reads "didn't accept Family time's password", not "isn't answering".
     - **Accepted risk:** someone who controls the api could publish a public key of their own. They could equally read what the owner types as it arrives, so this adds no exposure beyond an api compromise.
   - **Practice start and stop from Admin:**
     - **Asking:** Admin records the request (start for 1 to 12 hours, or stop), owner only and audited. The app never starts a container itself.
     - **Carrying it out:** on the server, `family-time-practice.timer` runs `./scripts/ft.sh practice sync` every minute. It reads the request through the CLI (`practice-request`) and runs the same `practice start` or `stop` as the command line.
     - **Reporting back:** it answers through `practice-state`: on and until when, with the link and the kiosk address, or off, or why it failed. The answer goes on standard input, so the link's key never appears on a command line.
     - **What Admin shows:** the result, the link included, which only the owner can see. Installing the timer is in `docs/setup/practice.md`.
3. **Last:**
   - **Backups (built):**
     - The two repositories are Admin settings, and the nightly backup reads them each run, over `backup.env` when that is still there.
     - The keys snapshot is gathered in a staging folder: `secrets/` without the keys repository's own password, `deploy/.state`, and a `backup.env` written from the values in force.
     - So `restore.sh --keys` on a bare server finds the data repository as before, though no such file exists on the live server.
   - **The files move into Admin, then go (built):**
     - After a good update, `update.sh` hands the remaining state files (network, AdGuard, ledger, practice, backup) to `admin-import` through the new version. That fills only settings not already set in Admin, each through its own check.
     - A file is removed only when every line of it is then in Admin. One that could not move stays, and the log names the setting to set by hand.
     - `init.sh` still writes them for a brand new server's first deploy, which has no database to ask, and that first good update moves them in.
     - From then on `update.sh`, `ft.sh`, the backup, the restore and the rollback drill read Admin. Reading it needs Compose, and Compose needs its required variables, so that one read supplies placeholders for any still unset. It starts only the CLI, publishes no port and never reaches AdGuard.

### A cold boot (found 15 December)

With the files gone, a boot could not read Admin, because Postgres was not yet running. Without Admin, `compose()` knew no AdGuard settings, so it started nothing, Postgres included. The fix:
- **Postgres starts first, alone.** `stack.sh up` starts it on its own (`postgres_up`, through `compose_bare`, which supplies placeholders for the settings Admin holds). Its service uses none of them, so this never recreates its container.
- **Then the rest:** `stack.sh` reads Admin, then starts everything else.
- **Tests:** `scripts/test/verify-ops.sh stack` covers a cold boot, an already-running Postgres, a Postgres that will not start, and stopping.
- **Not yet covered:** `update.sh` would meet the same deadlock only if run while Postgres is down, which now happens only after a boot that failed for some other reason. Start the stack first in that case (`systemctl start family-time`).

## Consequences

- **Admin is where an owner looks for any setting,** and the docs point there instead of at files.
- **A setting read at start-up only takes effect at the next update.** Admin says so beside it.
- **Tests:**
  - `apps/api/test/admin.test.ts` covers the sections, the checks, where each value comes from, the audit, the owner-only access and CSRF.
  - It also covers the kiosk address shown with pairing codes, and accepted as a Host.
