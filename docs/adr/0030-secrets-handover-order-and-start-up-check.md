# ADR 0030: The entrypoint hands secrets over files first, folder last, and the deploy tries it under compose.yml's settings

Status: proposed, 6 December 2026.

## Context

The homelab deploy of phase-9 on 4 December passed the whole gate, then failed at `update.sh` step 8, migrate. `compose run --rm migrate` printed `find: '/run/app-secrets': Permission denied` and exited 1 (`update.sh` exit 17). Nothing was deployed.

- **The Compose settings**: the `x-app` services (migrate, api, worker) drop every capability and add back only `CHOWN`, `FOWNER`, `SETUID` and `SETGID`. They also run with a read-only root, `no-new-privileges`, and `/run/app-secrets` as a tmpfs with mode 0700.
- **The entrypoint's order**: running as root, it copied the secrets in, then ran `chown -R node:node /run/app-secrets`, then `chmod 0500` on the folder, and only then `find /run/app-secrets -type f -exec chmod 0400 {} +`.
- **Why that fails**: by the time `find` ran, the folder belonged to `node` with mode 0500. Root without `DAC_READ_SEARCH` or `DAC_OVERRIDE` is just another user to the kernel, so it could not list the folder, and `set -e` stopped the entrypoint.
- **Not new**: the capability set, the tmpfs and the entrypoint's order all date from the first image commit (`1a25718`). ADR 0028 did not change them.
  - What made the failure appear on this deploy is not in the repository; it could be something that changed on the server, such as its Docker or kernel.
  - The order was wrong all along: it relied on root reading a folder it no longer owned.
- **Why the gate missed it**: the gate runs the tests in the test image, and the real-Postgres project runs its tests container without `compose.yml`'s `x-app` settings. Nothing ran the runtime image's entrypoint under the production capabilities, read-only root and tmpfs before migrate did.

## Decision

1. **The entrypoint hands secrets over in an order that needs no capability it lacks.** For each secret, by name: copy it in, `chmod 0400`, then `chown node:node`, all while root still owns the folder. Then `chown node:node` on the folder itself, and `chmod 0500` on it, last; `FOWNER` lets root change the mode of a folder it no longer owns.
   - Nothing runs as root after that but `setpriv`, which drops to `node`.
   - There is no `chown -R` or `find`, so nothing depends on the order of a recursive walk.
   - ADR 0028's least-privilege set is kept as it is.
2. **The deploy tries the new image's start-up before anything live changes.** After the gate, `update.sh` runs `startup_check`: the new runtime image's own entrypoint, through `compose run --rm --no-deps` on the worker, the service with the most secrets.
   - **Settings from the real file**: the capabilities, read-only root, tmpfs, no-new-privileges and the rest come from `compose.yml` itself, not a copy that could drift.
   - **Dummy secrets only**: a one-file override swaps just the secrets' source files for dummies.
   - **Inside the container**:
     1. root runs the real entrypoint;
     2. as `node`, the check confirms the app runs as `node`, reads every mounted secret, and cannot write to `/run/app-secrets`;
     3. back as root, it confirms root cannot write there either.
   - **On failure**: the deploy stops with exit 14 ("the gate failed"), before the real-Postgres tests, the snapshot or migrate.
3. **The deploy scenarios cover it**, with the fake Docker:
   - case 1 checks the call is made on the new image, from `compose.yml` plus an override that swaps the secrets for dummies and names no real secret path;
   - it also checks the check runs the image's entrypoint, before the real-Postgres tests;
   - case 35 checks that a failing check stops the deploy with exit 14 and nothing live changed.

## Rejected

- **Adding `DAC_READ_SEARCH`** (or `DAC_OVERRIDE`) to `cap_add`: it would make the old order work, but it gives root in every app container the power to read any file regardless of its permissions. That is exactly the power the least-privilege set exists to withhold. The reorder needs nothing it lacks.
- **Keeping `chown -R` with `find` moved before it**: it would work, but it still walks the folder as root in one pass and relies on that walk's order. Naming each file avoids both.
- **Running the check inside the test project**: the test project is a different Compose file with its own settings. Taking the settings from `compose.yml` itself is the point.

## Consequences

- **First run on the server**: the reorder and the start-up check are untested on Linux until the server runs them. The laptop cannot run containers, has no `setpriv` or `capsh`, and WSL is blocked by policy. The check is built so that the server's first run of it proves or disproves the reorder before migrate.
- **Cost**: each deploy starts one more short-lived container. It takes seconds, and it creates the stack's networks if they do not exist yet.
- **Future changes**: any change to `x-app`'s settings or the entrypoint that breaks start-up now fails the deploy at step 5, with "start-up check:" lines in the log saying what failed, instead of at migrate.
