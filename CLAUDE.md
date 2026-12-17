# Family time

Self-hosted family screen time and rewards platform. V1 is one family's 16-week pilot; V2 is a public release, so every decision must work for any household.

## Read first

- Brief: `docs/brief/build-prompt.md`. Order of authority when documents disagree: `docs/research/00-read-me-first.md`.
- Mock (visual source of truth): `docs/design/mock-screens.html`, captures in `docs/design/screenshots/`.
- Reuse report and how we build: `docs/reuse-report.md`. Current phase plan: `docs/plans/`.
- Phased build. Plan each phase, wait for approval, stop at the end and report (brief Part 23).
- Picking up from another session or machine: `HANDOVER.md` says where the work stands, what is waiting on the server, and how the owner wants work done.

## Commands (Windows laptop, Node 24, pnpm through corepack)

```bash
corepack pnpm install
corepack pnpm gate          # lint, dashes, secrets, tests, build, typecheck last
corepack pnpm gate:full     # plus the update.sh scenarios (about an hour here, seconds on Linux)
corepack pnpm --filter @family-time/db generate   # new migration from packages/db/src/schema.ts
```

This laptop cannot run containers and cannot reach the servers. Containers are built and tested only on the server by `scripts/update.sh` (its test stage runs the whole gate with no network, then the real-Postgres tests). The owner runs it and pastes the output. Hand over only `./scripts/update.sh`, never raw `docker compose` commands.

## Rules that never bend

- Control precedence, highest first: Pause, parent override, schedule blocks, allowed time (grants, always-allowed), default. Overrides always expire.
- One control service is the only writer to AdGuard. Nothing else writes to it, including the parent app and AI.
- AI only proposes. Writes become Proposal rows a parent approves. No AI on the kiosk, none that talks to the child.
- The ledger sits behind `LedgerPort`. No points deductions, punishments, sibling leaderboards, loss-framed streaks or system-generated variable rewards.
- Never edit a committed migration; add a new one. Migrations are additive only (a test enforces it), because `update.sh` rolls back images, never the database.
- British English. 24-hour times, stored in UTC, shown in Europe/London.
- No em dashes or en dashes anywhere, code included. Use "to" for ranges. `scripts/check-dashes.mjs` fails the gate.
- Secrets live in `secrets/` (git-ignored, made by `scripts/init.sh`) and are read through `NAME_FILE`. Never gitleaks.
- The repository is public (github.com/breakmylegs/family-time), history included. Never commit personal details: the family's real names, home or IP addresses, email addresses, keys, tokens or passwords. Use made-up names and example addresses (192.0.2.x, `*.example`). `scripts/check-secrets.mjs` guards the working tree in the gate; `node scripts/check-secrets.mjs --history` checks everything ever pushed.
- Ask before: a dependency not in brief Part 17, anything touching the home network, router, DNS or other containers.

## Layout

`apps/api` Fastify routes and the server CLI, `apps/worker` pg-boss jobs (heartbeat, reconciler, usage), `apps/parent` React app, `packages/domain` the control engine (pure), `packages/db` Drizzle schema, migrations and the rules loader (PGlite in tests), `packages/adguard-client` client, rules block, fake AdGuard, `packages/schemas` Zod, `packages/tokens` design tokens, `deploy/` Compose, Caddy, systemd, `scripts/` gate, init, update, drill, ft.sh.

## Traps already hit here

- Long shell heredocs fail on this machine. Write files with the Write tool.
- Every process start costs seconds on this laptop. Batch work into one process.
- PGlite takes seconds to start the first time in a test file; tests have a 30 second timeout.
- `trustProxy` must stay a function of the hop count. A number is ignored on Fastify 5.12.
