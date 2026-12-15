#!/usr/bin/env bash
# Scenario tests for scripts/backup.sh, restore.sh and verify.sh, with fake docker, restic and curl
# (scripts/test/ops-shims). Each case gets its own copy of the scripts and a fresh server folder,
# and checks the exit code AND what the script did: which calls it made, what it recorded, what it
# left behind. An exit code alone would count a syntax error as a pass.
#
#   bash scripts/test/verify-ops.sh                  every section
#   bash scripts/test/verify-ops.sh backup verify    some of them (backup, restore, verify)
set -uo pipefail

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
SHIMS="$REPO/scripts/test/ops-shims"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
chmod +x "$SHIMS"/* 2>/dev/null || true

passed=0
failed=0
cases=0
sections=" ${*:-backup restore restore-live verify measure baseline stack practice} "
wants() { [[ "$sections" == *" $1 "* ]]; }

new_case() {
  cases=$((cases + 1))
  CASE_NAME=$1
  C="$WORK/case$cases"
  H="$C/host"
  mkdir -p "$H/scripts/lib" "$H/deploy/.state" "$H/secrets" "$H/packages/db/migrations/meta"
  cp "$REPO/scripts/backup.sh" "$REPO/scripts/restore.sh" "$REPO/scripts/verify.sh" "$REPO/scripts/ft.sh" "$H/scripts/"
  cp "$REPO/scripts/lib/deploy-lib.sh" "$REPO/scripts/lib/backup-lib.sh" "$H/scripts/lib/"
  cp "$REPO/deploy/compose.yml" "$REPO/deploy/compose.restore.yml" "$H/deploy/"
  cp "$REPO/packages/db/migrations/meta/_journal.json" "$H/packages/db/migrations/meta/"
  echo abc123def456 > "$H/deploy/.state/current"
  echo IMAGE_TAG=abc123def456 > "$H/deploy/.state/image.env"
  echo LAN_IP=192.0.2.10 > "$H/deploy/.state/network.env"
  # The default since ADR 0022: the household's own AdGuard elsewhere on the home network.
  printf 'ADGUARD_MODE=external\nADGUARD_URL=http://192.0.2.53:3000\nADGUARD_USER=familytime\nADGUARD_CA=0\nADGUARD_ALLOW_UNTESTED=0\n' > "$H/deploy/.state/adguard.env"
  printf 'BACKUP_REPO=%s\nBACKUP_KEYS_REPO=%s\n' "$C/repo-data" "$C/repo-keys" > "$H/deploy/.state/backup.env"
  echo pw > "$H/secrets/postgres_password"
  echo rp > "$H/secrets/restic_password"
  echo kp > "$H/secrets/restic_keys_password"
  : > "$C/calls.log"
  CASE_OK=1
}

bundled_adguard() {
  printf 'ADGUARD_MODE=bundled\nADGUARD_URL=http://adguard:3000\nADGUARD_USER=familytime\nADGUARD_CA=0\nADGUARD_ALLOW_UNTESTED=0\n' > "$H/deploy/.state/adguard.env"
}

# run SCRIPT [ENV=VALUE...] [-- ARGS...]: runs a script with the fakes first on PATH. Sets RC.
run() {
  local script=$1
  shift
  local envs=() args=()
  while [ $# -gt 0 ]; do
    if [ "$1" = -- ]; then shift; args=("$@"); break; fi
    envs+=("$1")
    shift
  done
  RC=0
  (cd "$H" && env PATH="$SHIMS:$PATH" SHIM_LOG="$C/calls.log" FT_MIN_DUMP_BYTES=1024 "${envs[@]}" bash "scripts/$script" "${args[@]}" < /dev/null > "$C/out.log" 2>&1) || RC=$?
}

fail_check() { echo "    FAIL: $*"; CASE_OK=0; }
expect_rc() { [ "$RC" = "$1" ] || fail_check "exit $RC, expected $1"; }
expect_call() { grep -qE -- "$1" "$C/calls.log" || fail_check "no call matching: $1"; }
expect_no_call() { ! grep -qE -- "$1" "$C/calls.log" || fail_check "unexpected call matching: $1"; }
expect_out() { grep -qE -- "$1" "$C/out.log" || fail_check "output has no line matching: $1"; }
expect_recorded() { grep -qE -- "$1" "$C/calls.log.recorded" 2>/dev/null || fail_check "recorded nothing matching: $1"; }
expect_nothing_recorded() { [ ! -s "$C/calls.log.recorded" ] || fail_check "recorded: $(cat "$C/calls.log.recorded")"; }
# The call matching $1 comes before the call matching $2.
expect_order() {
  local a b
  a=$(grep -nE -- "$1" "$C/calls.log" | head -n 1 | cut -d: -f1)
  b=$(grep -nE -- "$2" "$C/calls.log" | head -n 1 | cut -d: -f1)
  [ -n "$a" ] && [ -n "$b" ] && [ "$a" -lt "$b" ] || fail_check "expected '$1' before '$2'"
}

# The last call matching $2 comes after the first call matching $1 (for a clean-up after a step).
expect_later() {
  local a b
  a=$(grep -nE -- "$1" "$C/calls.log" | head -n 1 | cut -d: -f1)
  b=$(grep -nE -- "$2" "$C/calls.log" | tail -n 1 | cut -d: -f1)
  [ -n "$a" ] && [ -n "$b" ] && [ "$b" -gt "$a" ] || fail_check "expected '$2' after '$1'"
}

end_case() {
  grep -q "fake .*: no rule" "$C/out.log" && fail_check "a call the fakes have no rule for: $(grep -h 'no rule' "$C/out.log" | head -n 1)"
  if [ "$CASE_OK" = 1 ]; then
    passed=$((passed + 1))
    echo "  PASS  $CASE_NAME"
  else
    failed=$((failed + 1))
    echo "  FAIL  $CASE_NAME (exit $RC)"
    # In full: a failing case's whole output, never its last few lines.
    sed 's/^/        | /' "$C/out.log"
  fi
}

if wants backup; then
echo "verify-ops: backup.sh"

new_case "refuses without the backup settings, and records nothing"
rm "$H/deploy/.state/backup.env"
run backup.sh
expect_rc 10
expect_out "Set both repositories in Admin, under Backups"
expect_nothing_recorded
expect_no_call "restic -r"
end_case

new_case "makes the repositories, dumps, checks, stores, checks again, then rotates and records"
run backup.sh
expect_rc 0
expect_call "restic -r $C/repo-data .* init"
expect_call "restic -r $C/repo-keys .* init"
expect_call "pg_dump -U family_time -d family_time --format=custom"
expect_call "pg_restore --list"
expect_call "backup --tag keys --host family-time secrets deploy/.state"
# The keys snapshot carries where the backups go, and never its own password (ADR 0035).
[ "$(cat "$C/calls.log.keysnap" 2>/dev/null)" = "$(printf 'BACKUP_REPO=%s\nBACKUP_KEYS_REPO=%s' "$C/repo-data" "$C/repo-keys")" ] || fail_check "the keys snapshot holds: $(cat "$C/calls.log.keysnap" 2>/dev/null)"
[ ! -e "$H/backups/staging-keys" ] || fail_check "the keys staging folder was left behind"
expect_order "restic -r $C/repo-data .* check" "restic -r $C/repo-data .* forget"
expect_recorded "--result ok --bytes 20000 --snapshot abcdef123456"
[ ! -e "$H/backups/staging" ] || fail_check "the staging folder was left behind"
[ ! -e "$H/.deploy/backup.lock" ] || fail_check "the lock was left behind"
end_case

new_case "refuses a dump below the size floor, and records why"
run backup.sh SHIM_DUMP_BYTES=100
expect_rc 30
expect_recorded "--result failed --problem the dump is only 100 bytes, smaller than 1024, so it is probably incomplete"
expect_no_call "backup --json"
end_case

new_case "refuses a dump with a table missing"
run backup.sh SHIM_FAIL=list
expect_rc 30
expect_recorded "no data for ledger_entries"
end_case

new_case "never forgets old snapshots when the check fails"
run backup.sh SHIM_FAIL=check
expect_rc 33
expect_no_call " forget "
expect_recorded "did not pass restic check"
end_case

new_case "waits for a running deploy"
mkdir -p "$H/.deploy/lock"
run backup.sh
expect_rc 11
expect_no_call "pg_dump"
expect_nothing_recorded
end_case

# 10 December: the keys snapshot runs from inside its staging folder, and its password was named
# relative to the working directory, which the stage leaves the password out of.
new_case "stores the keys snapshot when run from another folder, with an absolute password path"
mkdir -p "$C/elsewhere"
RC=0
(cd "$C/elsewhere" && env PATH="$SHIMS:$PATH" SHIM_LOG="$C/calls.log" FT_MIN_DUMP_BYTES=1024 bash "$H/scripts/backup.sh" < /dev/null > "$C/out.log" 2>&1) || RC=$?
expect_rc 0
expect_call "backup --tag keys --host family-time secrets deploy/.state"
grep -q "Resolving password failed" "$C/out.log" && fail_check "restic could not find the keys password"
# Every restic call names its password file by an absolute path, wherever it runs from.
grep "restic .*--password-file" "$C/calls.log" | grep -qv -- "--password-file /" && fail_check "a restic call named its password file by a relative path: $(grep "restic .*--password-file" "$C/calls.log" | grep -v -- "--password-file /" | head -n 1)"
[ "$(cat "$C/calls.log.keysnap" 2>/dev/null)" = "$(printf 'BACKUP_REPO=%s\nBACKUP_KEYS_REPO=%s' "$C/repo-data" "$C/repo-keys")" ] || fail_check "the keys snapshot holds: $(cat "$C/calls.log.keysnap" 2>/dev/null)"
expect_recorded "--result ok"
end_case

# 12 and 13 December: family-time-backup.service runs as root with no HOME, and restic had no cache.
new_case "backs up with no HOME, as systemd starts it, with restic's cache in the install's own folder"
RC=0
(cd "$H" && env -u HOME -u XDG_CACHE_HOME -u RESTIC_CACHE_DIR PATH="$SHIMS:$PATH" SHIM_LOG="$C/calls.log" FT_MIN_DUMP_BYTES=1024 bash scripts/backup.sh < /dev/null > "$C/out.log" 2>&1) || RC=$?
expect_rc 0
grep -q "unable to open cache" "$C/out.log" && fail_check "restic had no cache"
expect_call "backup --tag keys --host family-time secrets deploy/.state"
expect_recorded "--result ok"
[ -d "$H/backups/restic-cache" ] || fail_check "no backups/restic-cache"
end_case

new_case "the restore drill works with no HOME too"
RC=0
(cd "$H" && env -u HOME -u XDG_CACHE_HOME -u RESTIC_CACHE_DIR PATH="$SHIMS:$PATH" SHIM_LOG="$C/calls.log" SHIM_MIGRATIONS=12 bash scripts/restore.sh < /dev/null > "$C/out.log" 2>&1) || RC=$?
expect_rc 0
expect_out "drill passed"
end_case

new_case "takes where backups go from Admin, with no backup.env, and writes it into the keys snapshot (ADR 0035)"
rm "$H/deploy/.state/backup.env"
run backup.sh "SHIM_ADMIN_ENV=BACKUP_REPO=$C/admin-data
BACKUP_KEYS_REPO=$C/admin-keys"
expect_rc 0
expect_call "restic -r $C/admin-data .* init"
expect_call "restic -r $C/admin-keys .* init"
[ "$(cat "$C/calls.log.keysnap" 2>/dev/null)" = "$(printf 'BACKUP_REPO=%s\nBACKUP_KEYS_REPO=%s' "$C/admin-data" "$C/admin-keys")" ] || fail_check "the keys snapshot holds: $(cat "$C/calls.log.keysnap" 2>/dev/null)"
[ ! -e "$H/deploy/.state/backup.env" ] || fail_check "a backup.env was written on the server"
end_case

# 9 December: the only backup on the new server failed with "could not make the data repository",
# and restic's reason was thrown away.
new_case "a repository that is there but will not open is reported in restic's words, and never made again"
run backup.sh SHIM_FAIL=wrongpw
expect_rc 32
expect_out "the data repository at $C/repo-data is there but will not open: restic said: Fatal: wrong password or no key found"
expect_no_call "restic -r $C/repo-data .* init"
end_case

new_case "when a repository cannot be made, restic's reason is in the message"
run backup.sh SHIM_FAIL=initfail
expect_rc 32
expect_out "could not make the data repository at $C/repo-data: restic said: Fatal: create repository at $C/repo-data failed: mkdir $C/repo-data: permission denied"
end_case

new_case "backs up with every setting in Admin and no settings files at all"
rm -f "$H/deploy/.state/backup.env" "$H/deploy/.state/network.env" "$H/deploy/.state/adguard.env"
run backup.sh "SHIM_ADMIN_ENV=LAN_IP=192.0.2.10
ADGUARD_MODE=external
ADGUARD_URL=http://192.0.2.53:3000
ADGUARD_USER=familytime
BACKUP_REPO=$C/admin-data
BACKUP_KEYS_REPO=$C/admin-keys"
expect_rc 0
expect_out "made the data repository at $C/admin-data"
expect_call "exec -T postgres pg_dump"
expect_recorded "--result ok"
end_case

new_case "refuses a backup.env that would run a command"
printf 'BACKUP_REPO=/x;touch${IFS}%s/pwned\nBACKUP_KEYS_REPO=/y\n' "$C" > "$H/deploy/.state/backup.env"
run backup.sh
expect_rc 10
[ ! -e "$C/pwned" ] || fail_check "backup.env ran a command"
expect_no_call "pg_dump"
end_case

new_case "stops Besu for its copy, and starts it again even when the copy fails"
echo COMPOSE_PROFILES=ledger-besu > "$H/deploy/.state/ledger.env"
run backup.sh SHIM_VOLUMES="family-time_besu-data" SHIM_FAIL=copy
expect_rc 31
expect_call "stop besu"
expect_call "start besu"
end_case

new_case "copies the bundled AdGuard and the Besu chain when they exist"
echo COMPOSE_PROFILES=ledger-besu > "$H/deploy/.state/ledger.env"
bundled_adguard
run backup.sh SHIM_VOLUMES="family-time_adguard-conf family-time_besu-data"
expect_rc 0
expect_call "family-time_adguard-conf:/src:ro"
expect_call "family-time_besu-data:/src:ro"
expect_order "stop besu" "start besu"
end_case

new_case "leaves an AdGuard that runs elsewhere to its own backups, even with an old volume about"
run backup.sh SHIM_VOLUMES="family-time_adguard-conf"
expect_rc 0
expect_no_call "family-time_adguard-conf"
expect_out "AdGuard runs elsewhere on the home network: it is backed up wherever it runs"
end_case

fi

if wants restore; then
echo "verify-ops: restore.sh"

new_case "the drill restores into a scratch database, checks it, and removes it"
run restore.sh SHIM_MIGRATIONS=12
expect_rc 0
expect_call "compose -p family-time-restore -f deploy/compose.restore.yml up -d --wait postgres"
expect_call "pg_restore -U family_time -d family_time --no-owner --exit-on-error /restore/family_time.dump"
expect_call "compose -p family-time-restore -f deploy/compose.restore.yml down -v"
# Nothing live is changed. The only calls on the live project read where the backups are (ADR 0035).
expect_no_call "compose -f deploy/compose.yml (up|stop|start|down|restart|exec)"
grep "compose -f deploy/compose.yml run" "$C/calls.log" | grep -qv "cli.js deploy-settings" && fail_check "the drill ran something else on the live project"
expect_out "drill passed"
expect_out "AdGuard's settings: readable"
end_case

new_case "the drill finds the backups through Admin when there is no backup.env"
rm "$H/deploy/.state/backup.env"
run restore.sh SHIM_MIGRATIONS=12 "SHIM_ADMIN_ENV=BACKUP_REPO=$C/repo-data
BACKUP_KEYS_REPO=$C/repo-keys"
expect_rc 0
expect_call "restic -r $C/repo-data .* restore latest"
expect_out "drill passed"
end_case

new_case "the drill passes on a backup with no AdGuard copy, and says where AdGuard is kept"
run restore.sh SHIM_MIGRATIONS=12 SHIM_NO_ADGUARD=1
expect_rc 0
expect_out "drill passed"
expect_out "AdGuard's settings: not in this backup"
end_case

new_case "the drill fails when a table is missing, and still removes the scratch database"
run restore.sh SHIM_MISSING=ledger_entries
expect_rc 41
expect_out "MISSING  ledger_entries"
expect_call "compose -p family-time-restore -f deploy/compose.restore.yml down -v"
end_case

new_case "the drill fails when the dump has more migrations than this version knows"
run restore.sh SHIM_MIGRATIONS=999
expect_rc 41
end_case

new_case "puts the keys back on a new server, keeping anything already there"
rm "$H/secrets/restic_password" "$H/secrets/restic_keys_password" "$H/deploy/.state/backup.env"
RC=0
(cd "$H" && printf 'the-keys-password\n' | env PATH="$SHIMS:$PATH" SHIM_LOG="$C/calls.log" bash scripts/restore.sh --keys --repo "$C/repo-keys" > "$C/out.log" 2>&1) || RC=$?
expect_rc 0
[ "$(cat "$H/secrets/restic_password")" = restored-restic ] || fail_check "secrets/restic_password was not restored"
[ "$(cat "$H/secrets/postgres_password")" = pw ] || fail_check "an existing secret was replaced"
[ "$(cat "$H/secrets/restic_keys_password")" = the-keys-password ] || fail_check "the keys password was not kept"
[ -s "$H/deploy/.state/backup.env" ] || fail_check "deploy/.state/backup.env was not restored"
grep -q '^ADGUARD_MODE=external$' "$H/deploy/.state/adguard.env" 2>/dev/null || fail_check "the AdGuard choice was not kept"
end_case

new_case "a new server gets back the AdGuard choice from the keys"
rm "$H/secrets/restic_password" "$H/secrets/restic_keys_password" "$H/deploy/.state/backup.env" "$H/deploy/.state/adguard.env"
RC=0
(cd "$H" && printf 'the-keys-password\n' | env PATH="$SHIMS:$PATH" SHIM_LOG="$C/calls.log" bash scripts/restore.sh --keys --repo "$C/repo-keys" > "$C/out.log" 2>&1) || RC=$?
expect_rc 0
expect_out "restored deploy/.state/adguard.env"
grep -q '^ADGUARD_URL=http://192.0.2.53:3000$' "$H/deploy/.state/adguard.env" 2>/dev/null || fail_check "deploy/.state/adguard.env was not restored"
end_case

new_case "--live refuses without a terminal to confirm in"
run restore.sh -- --live
expect_rc 42
expect_no_call "compose -f deploy/compose.yml stop"
expect_no_call "--clean"
end_case
fi

# ADR 0034: --live into a stack already running, a freshly deployed one included.
if wants restore-live; then
echo "verify-ops: restore.sh --live"

new_case "--live --confirm restores into a database of its own, checks it there, then swaps it in"
run restore.sh SHIM_MIGRATIONS=12 -- --live --confirm "restore live"
expect_rc 0
expect_order "exec -T postgres pg_dump -U family_time -d family_time" "stop api worker"
expect_order "stop api worker" "create database family_time_restoring"
expect_order "create database family_time_restoring" "pg_restore -U family_time -d family_time_restoring --no-owner --exit-on-error --single-transaction"
expect_order "pg_restore -U family_time -d family_time_restoring" "psql -U family_time -d family_time_restoring -At -c select count"
expect_order "psql -U family_time -d family_time_restoring -At -c select count" "alter database family_time rename to family_time_replaced"
expect_order "alter database family_time rename to family_time_replaced" "alter database family_time_restoring rename to family_time"
expect_order "alter database family_time_restoring rename to family_time" "drop database family_time_replaced with \(force\)"
expect_order "drop database family_time_replaced with \(force\)" "compose -f deploy/compose.yml up -d"
# Never --clean over the live database: it cannot drop pg-boss's partitioned tables.
expect_no_call "--clean"
expect_no_call "compose -f deploy/compose.yml exec -T postgres pg_restore -U family_time -d family_time "
expect_out "the restored database is now the live one"
expect_out "done. Next: ./scripts/verify.sh"
end_case

new_case "--live --confirm refuses any other words"
run restore.sh -- --live --confirm "yes"
expect_rc 42
expect_out "not restored"
expect_no_call "stop api worker"
expect_no_call "create database"
end_case

new_case "--live leaves the live database alone when the restore fails, and starts the stack again"
run restore.sh SHIM_MIGRATIONS=12 SHIM_FAIL=livepgrestore -- --live --confirm "restore live"
expect_rc 40
expect_out "the live database was not touched"
expect_no_call "rename to"
expect_later "pg_restore -U family_time -d family_time_restoring" "drop database if exists family_time_restoring with \(force\)"
expect_order "stop api worker" "compose -f deploy/compose.yml up -d"
end_case

new_case "--live keeps the live database when the restored one fails its check"
run restore.sh SHIM_MIGRATIONS=12 SHIM_MISSING_LIVE=ledger_entries -- --live --confirm "restore live"
expect_rc 41
expect_out "drill passed"
expect_out "MISSING  ledger_entries"
expect_out "the live one was kept as it was"
expect_no_call "rename to"
expect_later "psql -U family_time -d family_time_restoring" "drop database if exists family_time_restoring with \(force\)"
end_case

new_case "--live keeps the live database when the swap is refused"
run restore.sh SHIM_MIGRATIONS=12 SHIM_FAIL=swap -- --live --confirm "restore live"
expect_rc 40
expect_out "the live one was kept as it was"
expect_no_call "drop database family_time_replaced with \(force\)"
expect_later "rename to family_time_replaced" "drop database if exists family_time_restoring with \(force\)"
end_case

new_case "an answer piped in is never swallowed by the drill: --live without a terminal still asks for --confirm"
RC=0
(cd "$H" && printf 'restore live\nrestore live\nrestore live\n' | env PATH="$SHIMS:$PATH" SHIM_LOG="$C/calls.log" SHIM_MIGRATIONS=12 bash scripts/restore.sh --live > "$C/out.log" 2>&1) || RC=$?
expect_rc 42
expect_out "drill passed"
expect_out "add --confirm"
expect_no_call "drill read stdin"
expect_no_call "stop api worker"
end_case

fi

if wants verify; then
echo "verify-ops: verify.sh"

probe_closed() { cat > "$C/probe" <<'EOF'
#!/usr/bin/env bash
[ "$2" = 53 ] || [ "$2" = "${OPEN_PORT:-none}" ]
EOF
chmod +x "$C/probe"; }

new_case "all green"
probe_closed
bundled_adguard
run verify.sh FT_PORT_PROBE="$C/probe" -- --url https://family.example.com
expect_rc 0
expect_out "all green"
expect_out "Postgres is not reachable on port 5432"
expect_out "signed-out requests are refused"
end_case

# 9 December: once the update had moved the files into Admin, verify.sh never read Admin.
new_case "all green with every setting in Admin and no settings files at all (ADR 0035)"
# An AdGuard elsewhere: nothing answers on any port here, DNS included.
printf '#!/usr/bin/env bash\nexit 1\n' > "$C/probe"
chmod +x "$C/probe"
rm -f "$H/deploy/.state/network.env" "$H/deploy/.state/adguard.env"
run verify.sh FT_PORT_PROBE="$C/probe" "SHIM_ADMIN_ENV=LAN_IP=192.0.2.10
ADGUARD_MODE=external
ADGUARD_URL=http://192.0.2.53:3000
ADGUARD_USER=familytime
ADGUARD_CA=0
ADGUARD_ALLOW_UNTESTED=0"
expect_rc 0
expect_out "all green"
expect_out "AdGuard runs elsewhere on the home network \(http://192.0.2.53:3000\)"
expect_call "cli.js deploy-settings"
# Read once, not once per check.
[ "$(grep -c "cli.js deploy-settings" "$C/calls.log")" = 1 ] || fail_check "Admin was read $(grep -c "cli.js deploy-settings" "$C/calls.log") times"
end_case

new_case "with no settings files, any script's compose() reads Admin by itself"
rm -f "$H/deploy/.state/network.env" "$H/deploy/.state/adguard.env"
printf '%s\n' '. scripts/lib/deploy-lib.sh' 'IMAGE_TAG=abc123def456 compose ps --status running -q postgres' > "$H/scripts/zz-compose.sh"
run zz-compose.sh "SHIM_ADMIN_ENV=LAN_IP=192.0.2.10
ADGUARD_MODE=external
ADGUARD_URL=http://192.0.2.53:3000
ADGUARD_USER=familytime"
expect_rc 0
expect_call "cli.js deploy-settings"
expect_call "compose -f deploy/compose.yml ps --status running -q postgres"
end_case

new_case "when Admin cannot be read, the message says why"
rm -f "$H/deploy/.state/network.env" "$H/deploy/.state/adguard.env"
printf '%s\n' '. scripts/lib/deploy-lib.sh' 'IMAGE_TAG=abc123def456 compose ps' > "$H/scripts/zz-compose.sh"
run zz-compose.sh SHIM_FAIL=adminread
expect_rc 1
expect_out "doesn't know which AdGuard Home to use yet.* Admin could not be read: reading Admin through family-time:abc123def456 failed: Error response from daemon: no such image"
end_case

new_case "with an AdGuard elsewhere, no DNS on this server is expected"
cat > "$C/probe" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
chmod +x "$C/probe"
run verify.sh FT_PORT_PROBE="$C/probe"
expect_rc 0
expect_out "AdGuard runs elsewhere on the home network \(http://192.0.2.53:3000\)"
end_case

new_case "with an AdGuard elsewhere, DNS still answering here is a finding"
probe_closed
run verify.sh FT_PORT_PROBE="$C/probe"
expect_rc 1
expect_out "FAIL  something answers DNS on 192.0.2.10:53"
end_case

new_case "with the bundled AdGuard, home DNS not answering here is a finding"
bundled_adguard
cat > "$C/probe" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
chmod +x "$C/probe"
run verify.sh FT_PORT_PROBE="$C/probe"
expect_rc 1
expect_out "FAIL  home DNS does not answer on 192.0.2.10:53"
end_case

new_case "a database reachable from outside Docker is a finding"
probe_closed
run verify.sh FT_PORT_PROBE="$C/probe" OPEN_PORT=5432
expect_rc 1
expect_out "FAIL  Postgres answers on port 5432"
end_case

new_case "a readiness check failing is a finding, named"
probe_closed
run verify.sh FT_PORT_PROBE="$C/probe" SHIM_FAIL=ready
expect_rc 1
expect_out "worker \(no heartbeat yet\)"
end_case

new_case "a different commit from the one deployed is a finding"
probe_closed
run verify.sh FT_PORT_PROBE="$C/probe" SHIM_COMMIT=000000000000
expect_rc 1
expect_out "commit '000000000000'"
end_case

new_case "an api that does not answer is unreachable, never a pass"
probe_closed
run verify.sh FT_PORT_PROBE="$C/probe" SHIM_FAIL=api
expect_rc 2
end_case
fi

measure_case() {
  new_case "$1"
  cp "$REPO/scripts/measure.sh" "$H/scripts/"
  cp "$REPO/scripts/lib/baseline.sh" "$H/scripts/lib/"
  printf 'LEDGER_ADAPTER=besu\nCOMPOSE_PROFILES=ledger-besu\n' > "$H/deploy/.state/ledger.env"
}

if wants measure; then
echo "verify-ops: measure.sh"

measure_case "reports every container, the chain, Postgres and Docker's disk, in full"
run measure.sh -- --sample 1
expect_rc 0
for s in "when and what" "host" "containers: limits" "containers: memory now" "Besu ledger" "Postgres" "Docker disk use" "growth per day"; do expect_out "^===== $s"; done
expect_out "deployed: abc123def456"
expect_out "docker: 29.1.0; compose: 2.40.0"
expect_out "family-time-besu-1 memory limit 1073741824 bytes"
# Two readings of besu, 2% and 1%: averaged, with the last memory reading.
expect_out "family-time-besu-1 mem 610MiB cpu-avg 1.50% \(2 readings\)"
expect_out "block now: 42"
expect_out "genesis qbft settings: \"qbft\": \{ \"emptyblockperiodseconds\": 3600"
expect_out "chain folder: 5000000 bytes"
expect_out "database: 9000000 bytes"
expect_out "settings: jit=off, max_connections=40"
expect_out "  0x000000000000000000000000000000000000f00d 1 t"
expect_out "Build Cache 40 0 2.5GB"
expect_out "the first report an hour or more old is the baseline"
[ "$(wc -l < "$H/.deploy/measure/history.tsv")" = 2 ] || fail_check "history.tsv should hold a header and one report"
expect_call "exec -T postgres psql -U family_time -d family_time -At"
expect_no_call " (stop|rm|down|up|restart|kill) "
end_case

measure_case "works out growth per day from a report a day older"
mkdir -p "$H/.deploy/measure"
printf 'epoch\tchain_bytes\tblock\tpg_bytes\n%s\t4000000\t18\t8000000\n' "$(( $(date -u +%s) - 86400 ))" > "$H/.deploy/measure/history.tsv"
run measure.sh SHIM_CHAIN_BYTES=5000000 SHIM_BLOCK=42 SHIM_PG_BYTES=9000000 -- --sample 0
expect_rc 0
expect_out "chain: (99[0-9]{4}|100[0-9]{4}) bytes a day, 2[34] blocks a day"
expect_out "database: (99[0-9]{4}|100[0-9]{4}) bytes a day"
[ "$(wc -l < "$H/.deploy/measure/history.tsv")" = 3 ] || fail_check "the report was not added to history.tsv"
end_case

measure_case "says when Besu is not running, and still reports the rest"
run measure.sh SHIM_FAIL=besudown -- --sample 0
expect_rc 0
expect_out "not running \(the ledger-besu profile is off"
expect_out "database: 9000000 bytes"
expect_no_call "exec -T besu"
end_case

measure_case "watches for the peak, per container and for the host"
run measure.sh -- --watch 1
expect_rc 0
expect_out "^===== peaks"
expect_out "family-time-besu-1 peak 612.5 MiB"
# 1.1 GiB is 1126.4 MiB: units are converted, not read as MiB.
expect_out "family-time-api-1 peak 1126.4 MiB"
expect_out "host used memory peak: [0-9]+ MiB"
end_case

measure_case "refuses an option it does not know"
run measure.sh -- --everything
expect_rc 2
end_case
fi

if wants baseline; then
echo "verify-ops: measure.sh --baseline"

# A fake cgroup v2 tree and /proc for --baseline. Besu's container and its java process use a
# quarter of a core while the baseline runs, through a writer in the background; the api's stand still.
fake_kernel() {
  K="$C/kernel"
  local g
  for g in docker-c1.scope docker-c3.scope docker.service; do mkdir -p "$K/cg/system.slice/$g"; done
  : > "$K/cg/cgroup.controllers"
  for g in docker-c1.scope docker-c3.scope docker.service; do echo "usage_usec 1000000" > "$K/cg/system.slice/$g/cpu.stat"; done
  echo 314572800 > "$K/cg/system.slice/docker-c1.scope/memory.current"
  printf 'anon 262144000\nfile 41943040\n' > "$K/cg/system.slice/docker-c1.scope/memory.stat"
  echo 400556032 > "$K/cg/system.slice/docker-c1.scope/memory.peak"
  echo '8:0 rbytes=0 wbytes=1048576 rios=0 wios=1' > "$K/cg/system.slice/docker-c1.scope/io.stat"
  echo 104857600 > "$K/cg/system.slice/docker-c3.scope/memory.current"
  printf 'anon 94371840\nfile 10485760\n' > "$K/cg/system.slice/docker-c3.scope/memory.stat"
  mkdir -p "$K/proc/101" "$K/proc/102" "$K/proc/5"
  echo '0::/system.slice/docker-c1.scope' > "$K/proc/101/cgroup"
  echo '0::/system.slice/docker-c3.scope' > "$K/proc/102/cgroup"
  echo '0::/system.slice/docker.service' > "$K/proc/5/cgroup"
  printf 'VmRSS:\t 307200 kB\n' > "$K/proc/101/status"
  printf 'VmRSS:\t 98304 kB\n' > "$K/proc/102/status"
  printf 'VmRSS:\t 61440 kB\n' > "$K/proc/5/status"
  echo '101 (java) S 1 1 1 0 -1 0 0 0 0 0 50 0 0 0 20 0 50' > "$K/proc/101/stat"
  echo '102 (node main) S 1 1 1 0 -1 0 0 0 0 0 30 0 0 0 20 0 12' > "$K/proc/102/stat"
  echo '5 (dockerd) S 1 1 1 0 -1 0 0 0 0 0 7 0 0 0 20 0 9' > "$K/proc/5/stat"
  echo 'cpu  1000 0 500 8000 10 0 0 0 0 0' > "$K/proc/stat"
  printf 'MemTotal:        4028000 kB\nMemAvailable:    2980000 kB\nCached:           512000 kB\nSwapTotal:       1048576 kB\nSwapFree:        1048576 kB\n' > "$K/proc/meminfo"
  echo '   8       0 sda 100 0 800 10 200 0 4096 20 0 0 0' > "$K/proc/diskstats"
  local ticks
  ticks=$(getconf CLK_TCK 2>/dev/null || echo 100)
  (
    t0=${EPOCHREALTIME/./}
    while [ -e "$K/cg" ]; do
      t=${EPOCHREALTIME/./}
      e=$((t - t0))
      echo "usage_usec $((1000000 + e / 4))" > "$K/cg/system.slice/docker-c1.scope/cpu.stat.new" && mv "$K/cg/system.slice/docker-c1.scope/cpu.stat.new" "$K/cg/system.slice/docker-c1.scope/cpu.stat"
      echo "101 (java) S 1 1 1 0 -1 0 0 0 0 0 $((50 + e * ticks / 4000000)) 0 0 0 20 0 50" > "$K/proc/101/stat.new" && mv "$K/proc/101/stat.new" "$K/proc/101/stat"
      # No sleep: each mv already costs a process start, which is slow on Windows.
    done
  ) &
  WRITER=$!
}

measure_case "takes a baseline from the kernel's counters: each container, each process, the host, Postgres and AdGuard"
fake_kernel
run measure.sh FT_CGROUP_ROOT="$K/cg" FT_PROC_ROOT="$K/proc" FT_BASELINE_STEP=2 -- --baseline 6 --label idle
kill "$WRITER" 2>/dev/null; wait "$WRITER" 2>/dev/null
expect_rc 0
expect_out "^===== baseline: idle, 6 seconds"
# Besu's container: 300 MiB now, 250 anon, 40 cache, 382 at its lifetime peak, a quarter of a core
# (the writer is a little uneven on a slow machine, so 15 to 35).
expect_out "^\| family-time-besu-1 \| 300\.0 \| 300\.0 \| 250\.0 \| 40\.0 \| 382\.0 \| (1[5-9]|2[0-9]|3[0-5])\.[0-9]{2} \| [0-9]+\.[0-9]{2} \| 0\.0 \|"
expect_out "^\| family-time-api-1 \| 100\.0 \| 100\.0 \| 90\.0 \| 10\.0 \| unknown \| 0\.00 \|"
expect_out "^\| docker\.service \|"
expect_out "^\| \*\*all containers\*\* \| 400\.0 \|"
expect_out "^\| \*\*host\*\* \(used = total less available\) \| 1023 \|"
expect_out "page cache 500 MiB, swap used 0 MiB"
expect_out "^\| family-time-besu-1 \| java \| 101 \| 300\.0 \| (1[5-9]|2[0-9]|3[0-5])\.[0-9]{2} \|"
expect_out "^\| family-time-api-1 \| node_main \| 102 \| 96\.0 \| 0\.00 \|"
expect_out "^\| docker\.service \| dockerd \| 5 \| 60\.0 \| 0\.00 \|"
expect_out "family-time-postgres-1 10000000000 \[\"CMD-SHELL\",\"pg_isready"
expect_out "^  transactions: [0-9.]+"
expect_out "^  rows written to public\.heartbeat: [0-9.]+"
expect_out "^  rows written to pgboss\.job: [0-9.]+"
grep -q "rows written to public.people" "$C/out.log" && fail_check "a table with no writes is listed"
expect_out "^  heartbeat 20"
expect_out "DNS cache: 4194304 bytes"
expect_out "^saved: \.deploy/measure/baseline-idle-[0-9T]+Z\.md"
ls "$H"/.deploy/measure/baseline-idle-*.md > /dev/null 2>&1 || fail_check "the baseline was not saved"
expect_no_call " (stop|rm|down|up|restart|kill) "
expect_no_call " stats "
end_case

measure_case "refuses a baseline label that is not a short name"
run measure.sh -- --baseline 3 --label "Idle Now"
expect_rc 2
end_case

measure_case "says so when there is no cgroup v2 to read"
mkdir -p "$C/nocg"
run measure.sh FT_CGROUP_ROOT="$C/nocg" -- --baseline 1 --label idle
expect_rc 3
expect_out "no cgroup v2 at"
end_case
fi

if wants stack; then
echo "verify-ops: stack.sh"

stack_case() {
  new_case "$1"
  cp "$REPO/scripts/stack.sh" "$H/scripts/"
  # As on a server since the move into Admin (ADR 0035): no settings files, all of it in Admin.
  rm -f "$H/deploy/.state/network.env" "$H/deploy/.state/adguard.env"
}
ALL_IN_ADMIN="LAN_IP=192.0.2.10
ADGUARD_MODE=external
ADGUARD_URL=http://192.0.2.53:3000
ADGUARD_USER=familytime
ADGUARD_CA=0
ADGUARD_ALLOW_UNTESTED=0"

# 15 December: after a reboot, stack.sh could not read Admin with Postgres down, so started nothing.
stack_case "a cold boot starts Postgres alone, then reads Admin, then starts the rest"
run stack.sh SHIM_COLD=1 "SHIM_ADMIN_ENV=$ALL_IN_ADMIN" -- up
expect_rc 0
expect_order "compose -f deploy/compose.yml up -d --wait postgres" "cli.js deploy-settings"
expect_order "cli.js deploy-settings" "compose -f deploy/compose.yml up -d$"
grep -q "doesn't know which AdGuard" "$C/out.log" && fail_check "Admin was not read at boot"
end_case

stack_case "with Postgres already running, it is not started again"
run stack.sh "SHIM_ADMIN_ENV=$ALL_IN_ADMIN" -- up
expect_rc 0
expect_no_call "up -d --wait postgres"
expect_call "compose -f deploy/compose.yml up -d$"
end_case

stack_case "says so when Postgres will not start, and starts nothing else"
run stack.sh SHIM_COLD=1 SHIM_FAIL=pgstart "SHIM_ADMIN_ENV=$ALL_IN_ADMIN" -- up
expect_rc 1
expect_out "Postgres did not start, so nothing else can"
expect_no_call "compose -f deploy/compose.yml up -d$"
end_case

stack_case "stops the stack"
run stack.sh "SHIM_ADMIN_ENV=$ALL_IN_ADMIN" -- stop
expect_rc 0
expect_call "compose -f deploy/compose.yml stop"
end_case
fi

if wants practice; then
echo "verify-ops: ft.sh practice"

practice_case() {
  new_case "$1"
  cp "$REPO/scripts/practice.sh" "$H/scripts/"
  echo 'PRACTICE_ORIGIN=https://practice.example' > "$H/deploy/.state/practice.env"
}

practice_case "starts a fresh practice family, touching only its own service and database, and prints a link whose key matches"
run ft.sh -- practice start
expect_rc 0
expect_order "rm --stop --force practice" "drop database if exists family_time_practice with \(force\)"
expect_order "drop database if exists family_time_practice" "create database family_time_practice"
expect_order "create database family_time_practice" "up -d --no-deps --wait practice"
expect_out "^  https://practice\.example/practice/enter\?key=[A-Za-z0-9_-]{43}$"
expect_out "^  http://192\.0\.2\.10:8181$"
expect_out "ready until [0-9]{2}:[0-9]{2} \(London time\)"
key=$(grep -o 'key=[A-Za-z0-9_-]*' "$C/out.log" | cut -d= -f2)
expect_recorded "PRACTICE_KEY_SHA256=$(printf '%s' "$key" | sha256sum | cut -d' ' -f1) "
expect_recorded "PRACTICE_ORIGIN=https://practice\.example$"
grep -q "$key" "$C/calls.log" "$C/calls.log.recorded" && fail_check "the key itself reached docker"
# Nothing live: no other service started, stopped or recreated, and never the family's database.
expect_no_call " up .*(api|worker|postgres|adguard|besu)"
expect_no_call " (stop|restart|down) "
expect_no_call "database (if exists )?family_time( |$)"
end_case

practice_case "shows the practice kiosk's public address when one is set (ADR 0034)"
printf 'PRACTICE_ORIGIN=https://practice.example\nPRACTICE_KIOSK_PUBLIC_URL=http://192.0.2.21:8181\n' > "$H/deploy/.state/practice.env"
run ft.sh -- practice start
expect_rc 0
expect_out "^  http://192\.0\.2\.21:8181$"
grep -q "192.0.2.10:8181" "$C/out.log" && fail_check "the publish address was shown"
end_case

# ADR 0035: settings set in Admin, read through the image's CLI, win over the files.
practice_case "takes the practice address from Admin, with no practice.env at all"
rm "$H/deploy/.state/practice.env"
run ft.sh "SHIM_ADMIN_ENV=PRACTICE_ORIGIN=https://practice.admin.example
PRACTICE_KIOSK_PUBLIC_URL=http://192.0.2.22:8181" -- practice start
expect_rc 0
expect_call "cli.js deploy-settings"
expect_out "^  https://practice\.admin\.example/practice/enter\?key="
expect_out "^  http://192\.0\.2\.22:8181$"
expect_recorded "PRACTICE_ORIGIN=https://practice\.admin\.example$"
end_case

practice_case "prefers Admin's practice address to the file's"
run ft.sh "SHIM_ADMIN_ENV=PRACTICE_ORIGIN=https://practice.admin.example" -- practice start
expect_rc 0
expect_out "^  https://practice\.admin\.example/practice/enter"
grep -q "https://practice.example/" "$C/out.log" && fail_check "the file's address was used"
end_case

practice_case "never uses an Admin line that is not in its expected form, and does not print its value"
run ft.sh "SHIM_ADMIN_ENV=PRACTICE_ORIGIN=https://evil.example/\$(id)
LAN_IP=192.0.2.10;reboot" -- practice start
expect_rc 0
expect_out "Admin setting PRACTICE_ORIGIN is not in the expected form"
expect_out "Admin setting LAN_IP is not in the expected form"
grep -q 'evil\|reboot' "$C/out.log" && fail_check "a refused value was printed"
expect_out "^  https://practice\.example/practice/enter"
end_case

# ADR 0035: Admin asks, the server's timer runs `practice sync`, which does it and answers.
practice_case "sync starts the practice family Admin asked for, and gives Admin the link on standard input"
run ft.sh "SHIM_PRACTICE_REQUEST=start 2" -- practice sync
expect_rc 0
expect_order "cli.js practice-request" "up -d --no-deps --wait practice"
expect_order "up -d --no-deps --wait practice" "cli.js practice-state"
grep -qE '^\{"status":"on","until":"[0-9T:-]+Z","link":"https://practice\.example/practice/enter\?key=[A-Za-z0-9_-]{43}","kioskUrl":"http://192\.0\.2\.10:8181"\}$' "$C/calls.log.state" 2>/dev/null || fail_check "Admin was not told: $(cat "$C/calls.log.state" 2>/dev/null)"
# The link and its key reach the CLI on standard input only, never a command line.
key=$(grep -o 'key=[A-Za-z0-9_-]*' "$C/calls.log.state" | head -n 1 | cut -d= -f2)
[ -n "$key" ] && grep -q "$key" "$C/calls.log" && fail_check "the key reached a command line"
end_case

practice_case "sync stops it when Admin asks, and says so"
run ft.sh "SHIM_PRACTICE_REQUEST=stop" -- practice sync
expect_rc 0
expect_call "drop database if exists family_time_practice"
grep -qx '{"status":"off"}' "$C/calls.log.state" 2>/dev/null || fail_check "Admin was not told it stopped"
end_case

practice_case "sync does nothing when nothing was asked"
run ft.sh -- practice sync
expect_rc 0
expect_no_call "up -d"
expect_no_call "database"
[ ! -s "$C/calls.log.state" ] || fail_check "Admin was told something: $(cat "$C/calls.log.state")"
end_case

practice_case "sync tells Admin when the practice family could not start, in plain words"
run ft.sh "SHIM_PRACTICE_REQUEST=start 3" SHIM_FAIL=practiceup -- practice sync
expect_rc 1
grep -qE '^\{"status":"failed","problem":"[^"]*PGDATABASE must be family_time_practice[^"]*"\}$' "$C/calls.log.state" 2>/dev/null || fail_check "Admin was not told why: $(cat "$C/calls.log.state" 2>/dev/null)"
end_case

practice_case "lasts the hours asked for, and refuses more than 12"
run ft.sh -- practice start --hours 13
expect_rc 2
expect_no_call "up -d"
end_case

practice_case "cleans up when it cannot start, and shows why"
run ft.sh SHIM_FAIL=practiceup -- practice start
expect_rc 1
expect_out "did not start"
expect_out "PGDATABASE must be family_time_practice"
up_at=$(grep -n "up -d --no-deps --wait practice" "$C/calls.log" | head -n 1 | cut -d: -f1)
rm_at=$(grep -n "rm --stop --force practice" "$C/calls.log" | tail -n 1 | cut -d: -f1)
[ -n "$up_at" ] && [ -n "$rm_at" ] && [ "$rm_at" -gt "$up_at" ] || fail_check "the practice service was not removed after the failed start"
[ "$(grep -c 'drop database if exists family_time_practice' "$C/calls.log")" = 2 ] || fail_check "the database was not dropped after the failed start"
end_case

practice_case "needs the practice hostname first"
rm "$H/deploy/.state/practice.env"
run ft.sh -- practice start
expect_rc 1
expect_out "doesn.t know the practice family.s web address yet"
expect_no_call "create database"
end_case

practice_case "refuses a practice.env that holds anything else"
printf 'PRACTICE_ORIGIN=https://practice.example\nIMAGE_TAG=evil\n' > "$H/deploy/.state/practice.env"
run ft.sh -- practice start
expect_rc 1
expect_out "may only hold"
expect_no_call "create database"
end_case

practice_case "stops it and deletes its database"
run ft.sh -- practice stop
expect_rc 0
expect_order "rm --stop --force practice" "drop database if exists family_time_practice"
expect_out "its database is gone"
end_case
fi

echo
echo "verify-ops: $passed of $cases passed"
[ "$failed" = 0 ]
