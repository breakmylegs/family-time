# ADR 0033: A practice family on the server, for trying phones and tablets first

Status: proposed, 7 December 2026.

## Context

The owner wants to try the kiosk and the parent app on real phones and tablets before the family uses them. That means being each adult in turn, and each child on a kiosk, without touching the real family's data, its AdGuard or anyone's phone.

A few things already in place shape how this can work:
- **One household per install.** `theHousehold()`, the reconciler and the usage reader all take the oldest household. A second household in the live database is not supported.
- **Sign-in cookies need HTTPS.** They are `__Host-` cookies, so they must be Secure (ADR 0007). A phone can therefore only try the parent app over HTTPS.
- **The demo family lived only in `apps/api/dev`,** which is never in the image. The dev server's PGlite is a dev dependency only.

The owner chose to run it on the server, reached through their own Caddy on a hostname of its own.

## Decision

### Its own database and service

The `practice` Compose service runs the real api and kiosk code (`apps/api/dist/practice/server.js`) against its own database, `family_time_practice`, in the live Postgres.

- **It refuses any other database** (`practiceProblems`).
- **It refuses a database that holds any family but the practice one.**
- **Every start begins from a fresh database,** seeded with the mock's made-up family: Mum (owner), Dad (parent), Gran (carer), Ollie and Jamie. The seed moved from `apps/api/dev` to `apps/api/src/practice/family.ts`, so the dev server, the end-to-end tests and the practice server all seed the same family.

### Kept apart from everything real

The service is deliberately not built from the live services' template.

- **It holds the Postgres password and nothing else.** It has no AdGuard password, master key, push key or sign-in secret, so AI, push, MCP and owner sign-in stay off.
- **It joins only the internal network, which has no way out, and Caddy's.**
- **It reconciles in-process against a fake AdGuard.** The real one never hears from it.
- **Its ledger is the Postgres adapter.**
- **Its kiosk is published on the LAN address only,** on port 8181, like the real one on 8180.

### A clock that runs

The practice clock starts at the mock's Monday 18:32 and runs on in real time. Overrides and planned time end as they would, and the schedule moves on. The parent app and kiosk take every time from the server, so the device's own clock never disagrees with it.

### Who to be

- **The link.** `./scripts/ft.sh practice start` prints a link with a random key. The server holds only the key's SHA-256. Opening the link sets a `__Host-ft_practice` cookie (HttpOnly, Secure, SameSite=Strict) until the practice ends, on as many phones and tablets as the owner opens it on.
- **The picker.** `/practice` lists the practice family's active adults. Choosing one starts a session exactly as a real sign-in does (`startSession`), then opens the app as that person.
- **Why the choice can be a GET.** The Strict cookie is the guard: a request from another site never carries it. The link itself answers with a page rather than a redirect, because a Strict cookie is not sent on a redirect that began on another site.
- **Children** are never in the picker. They are practised the real way: open the practice kiosk, pair it with a code from Settings (signed in as Mum), then pick who is here, PIN and all.

### Starting and stopping

- **`./scripts/ft.sh practice start [--hours N]`** (3 by default, 1 to 12):
  - removes any earlier practice and its database;
  - makes the database again;
  - starts only the practice service (`up -d --no-deps --wait practice`);
  - prints the link and the kiosk's address.
  
  If the server does not become ready, the script prints the server's log and cleans up.
- **The server stops itself** when the time is up. Its restart policy is "no", so it stays stopped.
- **`./scripts/ft.sh practice stop`** ends it at once and deletes its database.
- **`status`** says whether it is on.
- **It needs a hostname first.** `deploy/.state/practice.env` holds `PRACTICE_ORIGIN=https://<the practice hostname>` and, optionally, `PRACTICE_KIOSK_PORT`. Anything else in the file is refused.
- **Caddy needs one site block,** `deploy/caddy/family-time-practice.caddy`, which Home Services adds.

## Consequences

- **The api now depends on the worker package at runtime,** for the reconciler the practice server runs in-process. It is a workspace package, so nothing new is downloaded.
- **Backups never include the practice database.** They dump only `family_time`.
- **While practice runs, it uses up to 256 MB and half a CPU.** It is off unless started, and it stops itself.
- **A practice passkey belongs to the practice hostname,** so it can never sign in to the real site.
