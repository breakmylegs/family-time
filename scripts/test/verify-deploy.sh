#!/usr/bin/env bash
# Scenario tests for scripts/update.sh, with a fake docker and real git. Each case gets its own
# throwaway origin and server checkout, runs update.sh, and checks the exit code AND what the
# script did (which docker calls it made, what state it left). An exit code alone would count a
# syntax error as a pass.
#
#   bash scripts/test/verify-deploy.sh
set -uo pipefail

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
SHIMS="$REPO/scripts/test/shims"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
GIT=(git -c user.name=test -c user.email=test@example.invalid -c init.defaultBranch=main -c advice.detachedHead=false -c core.autocrlf=false)

passed=0
failed=0
cases=0

# A template origin and server checkout, copied for each case.
make_template() {
  local t="$WORK/template"
  mkdir -p "$t/seed"
  "${GIT[@]}" init -q --bare "$t/origin.git"
  mkdir -p "$t/seed/scripts/lib" "$t/seed/deploy"
  cp "$REPO/scripts/update.sh" "$t/seed/scripts/"
  cp "$REPO/scripts/lib/deploy-lib.sh" "$t/seed/scripts/lib/"
  cp "$REPO/deploy/compose.yml" "$REPO/deploy/compose.test.yml" "$t/seed/deploy/"
  cp "$REPO/.gitignore" "$REPO/.gitattributes" "$t/seed/"
  "${GIT[@]}" -C "$t/seed" init -q
  "${GIT[@]}" -C "$t/seed" add -A
  "${GIT[@]}" -C "$t/seed" commit -q -m seed
  "${GIT[@]}" -C "$t/seed" push -q "$t/origin.git" HEAD:main
  "${GIT[@]}" clone -q -c core.autocrlf=false "$t/origin.git" "$t/host"
  mkdir -p "$t/host/secrets" "$t/host/deploy/.state"
  echo pw > "$t/host/secrets/postgres_password"
  # Easy to spot, so a test can show it never reaches a command line.
  echo s3cret-adguard-pw > "$t/host/secrets/adguard_password"
  echo pem > "$t/host/secrets/vapid_private.pem"
  echo pub > "$t/host/secrets/vapid_public.txt"
  echo key > "$t/host/secrets/ledger_signer_key"
  echo key > "$t/host/secrets/besu_node_key"
  echo key > "$t/host/secrets/master_key"
  echo LAN_IP=192.0.2.10 > "$t/host/deploy/.state/network.env"
  # The default since ADR 0022: the household's own AdGuard elsewhere on the home network.
  external_adguard "$t/host"
}

# external_adguard HOST [URL] [CA] [ALLOW_UNTESTED] / bundled_adguard HOST: the AdGuard choice.
external_adguard() {
  printf 'ADGUARD_MODE=external\nADGUARD_URL=%s\nADGUARD_USER=familytime\nADGUARD_CA=%s\nADGUARD_ALLOW_UNTESTED=%s\n' \
    "${2:-http://192.0.2.53:3000}" "${3:-0}" "${4:-0}" > "$1/deploy/.state/adguard.env"
}
bundled_adguard() {
  printf 'ADGUARD_MODE=bundled\nADGUARD_URL=http://adguard:3000\nADGUARD_USER=familytime\nADGUARD_CA=0\nADGUARD_ALLOW_UNTESTED=0\n' > "$1/deploy/.state/adguard.env"
}

# new_case NAME: a fresh copy of the template. Sets C (case dir) and H (server checkout).
new_case() {
  cases=$((cases + 1))
  CASE_NAME=$1
  C="$WORK/case$cases"
  cp -r "$WORK/template" "$C"
  H="$C/host"
  git -C "$H" remote set-url origin "$C/origin.git"
  : > "$C/calls.log"
  CASE_OK=1
}

head12() { git -C "$1" rev-parse --short=12 HEAD; }

# push_commit [FILE TEXT]: a new commit on origin, made from the seed.
push_commit() {
  local file=${1:-CHANGE} text=${2:-change}
  "${GIT[@]}" -C "$C/seed" pull -q "$C/origin.git" main 2>/dev/null || true
  printf '%s\n' "$text" >> "$C/seed/$file"
  "${GIT[@]}" -C "$C/seed" add -A
  "${GIT[@]}" -C "$C/seed" commit -q -m "change $file"
  "${GIT[@]}" -C "$C/seed" push -q "$C/origin.git" HEAD:main
}

# push_commit_to BRANCH: a new commit on that origin branch.
push_commit_to() {
  "${GIT[@]}" -C "$C/seed" fetch -q "$C/origin.git" "$1"
  "${GIT[@]}" -C "$C/seed" checkout -q -B "$1" FETCH_HEAD
  printf 'change
' >> "$C/seed/PHASE"
  "${GIT[@]}" -C "$C/seed" add -A
  "${GIT[@]}" -C "$C/seed" commit -q -m "change on $1"
  "${GIT[@]}" -C "$C/seed" push -q "$C/origin.git" "HEAD:$1"
}

set_deployed() { mkdir -p "$H/deploy/.state"; echo "$1" > "$H/deploy/.state/current"; }

# run_update [ENV=VALUE...]: runs update.sh in the foreground with the fake docker. Sets RC.
run_update() {
  RC=0
  (cd "$H" && env PATH="$SHIMS:$PATH" SHIM_LOG="$C/calls.log" SHIM_PREV_TAG="$(cat deploy/.state/current 2>/dev/null)" "$@" \
    bash scripts/update.sh -f > "$C/out.log" 2>&1) || RC=$?
}

fail_check() { echo "    FAIL: $*"; CASE_OK=0; }
expect_rc() { [ "$RC" = "$1" ] || fail_check "exit $RC, expected $1"; }
expect_call() { grep -qE -- "$1" "$C/calls.log" || fail_check "no docker call matching: $1"; }
expect_no_call() { ! grep -qE -- "$1" "$C/calls.log" || fail_check "unexpected docker call matching: $1"; }
expect_out() { grep -qE -- "$1" "$C/out.log" || fail_check "output has no line matching: $1"; }
expect_state() { [ "$(cat "$H/deploy/.state/$1" 2>/dev/null)" = "$2" ] || fail_check "state $1 is '$(cat "$H/deploy/.state/$1" 2>/dev/null)', expected '$2'"; }
# The last call matching $2 comes after the first call matching $1.
expect_later() {
  local a b
  a=$(grep -nE -- "$1" "$C/calls.log" | head -n 1 | cut -d: -f1)
  b=$(grep -nE -- "$2" "$C/calls.log" | tail -n 1 | cut -d: -f1)
  [ -n "$a" ] && [ -n "$b" ] && [ "$b" -gt "$a" ] || fail_check "expected '$2' after '$1'"
}
expect_no_lock() { [ ! -e "$H/.deploy/lock" ] || fail_check "the lock was left behind"; }

end_case() {
  # A call the fake docker has no rule for means the case tested the fake, not update.sh.
  if grep -q "fake docker: no rule" "$C/out.log" "$H"/.deploy/logs/*.log 2>/dev/null; then
    fail_check "update.sh made a docker call the fake has no rule for:"
    grep -h "fake docker: no rule" "$H"/.deploy/logs/*.log 2>/dev/null | sort -u | sed 's/^/        /'
  fi
  if [ "$CASE_OK" = 1 ]; then
    passed=$((passed + 1))
    echo "  PASS  $CASE_NAME"
  else
    failed=$((failed + 1))
    echo "  FAIL  $CASE_NAME (exit $RC)"
    sed 's/^/        | /' "$C/out.log" | tail -n 15
  fi
}

make_template
echo "verify-deploy: update.sh scenarios"

case_1() {
  new_case "first deploy succeeds and records the tag"
  tag=$(head12 "$H")
  run_update
  expect_rc 0
  expect_call "build --target test -t family-time:test-$tag"
  expect_call "build-arg GIT_COMMIT=$tag"
  expect_call "run --rm --network none family-time:test-$tag"
  # ADR 0030: the new image's entrypoint under compose.yml's own settings, with dummy secrets only.
  expect_call "compose -f deploy/compose.yml -f .*override.yml run --rm --no-deps -T --entrypoint sh worker -c"
  grep -q "/usr/local/bin/docker-entrypoint.sh" "$C/calls.log.check" 2>/dev/null || fail_check "the start-up check does not run the image's entrypoint"
  for s in postgres_password adguard_password vapid_private.pem ledger_signer_key; do
    grep -q "^  $s:" "$C/calls.log.override" 2>/dev/null || fail_check "the start-up check's override does not swap $s"
  done
  ! grep -q "/secrets/" "$C/calls.log.override" 2>/dev/null || fail_check "the start-up check's override points at a real secret"
  local check_at pg_at
  check_at=$(grep -n 'entrypoint sh worker' "$C/calls.log" | head -n 1 | cut -d: -f1)
  pg_at=$(grep -n 'compose.test.yml up' "$C/calls.log" | head -n 1 | cut -d: -f1)
  [ -n "$check_at" ] && [ -n "$pg_at" ] && [ "$check_at" -lt "$pg_at" ] \
    || fail_check "the start-up check did not come before the real-Postgres tests"
  expect_call "compose.test.yml up .*IMAGE_TAG=$tag"
  # ADR 0034: restore.sh --live into a deployed stack, on real Postgres, before the project goes.
  expect_call "compose.test.yml run --rm restore-test .*IMAGE_TAG=$tag"
  expect_later "compose.test.yml up " "compose.test.yml run --rm restore-test"
  expect_later "compose.test.yml run --rm restore-test" "compose.test.yml down"
  expect_call "compose.test.yml down"
  expect_call "run --rm migrate .*IMAGE_TAG=$tag"
  expect_call "up -d api worker .*IMAGE_TAG=$tag"
  # The household's own AdGuard is checked from the server, with the login on curl's standard input
  # and never on its command line; nothing else is started: not the bundled AdGuard, and no
  # optional service the owner has not switched on.
  expect_call "curl .*http://192.0.2.53:3000/control/status \[login-on-stdin\]"
  ! grep -q s3cret-adguard-pw "$C/calls.log" || fail_check "the AdGuard password reached a command line"
  expect_out "AdGuard at http://192.0.2.53:3000: reachable, login works, version supported"
  expect_no_call "up -d adguard"
  expect_no_call "compose -f deploy/compose.yml up -d \[IMAGE_TAG"
  expect_out "no running database yet"
  expect_state current "$tag"
  expect_state image.env "IMAGE_TAG=$tag"
  expect_no_lock
  end_case
}

case_2() {
  new_case "second deploy dumps the database, then moves current to previous"
  old=$(head12 "$H"); set_deployed "$old"
  push_commit
  run_update SHIM_PG_RUNNING=1
  new=$(head12 "$H")
  expect_rc 0
  [ "$new" != "$old" ] || fail_check "the pull did not move HEAD"
  ls "$H"/backups/pre-deploy/*-before-"$new".dump > /dev/null 2>&1 || fail_check "no pre-deploy dump"
  expect_state current "$new"
  expect_state previous "$old"
  end_case
}

case_24() {
  new_case "starts the optional services the owner switched on, and never an external AdGuard"
  echo 'COMPOSE_PROFILES=ledger-besu,ai-local' > "$H/deploy/.state/ledger.env"
  run_update
  expect_rc 0
  expect_call "compose -f deploy/compose.yml up -d besu ollama \[IMAGE_TAG"
  end_case
}

case_25() {
  new_case "the bundled AdGuard starts with the stack, and is not checked from outside"
  bundled_adguard "$H"
  echo 'COMPOSE_PROFILES=ledger-besu' > "$H/deploy/.state/ledger.env"
  run_update
  expect_rc 0
  expect_call "compose -f deploy/compose.yml up -d adguard besu \[IMAGE_TAG"
  expect_no_call "^curl "
  expect_out "the bundled one"
  end_case
}

case_26() {
  new_case "an external AdGuard that cannot be reached stops the deploy before anything is built"
  run_update SHIM_ADGUARD=down
  expect_rc 10
  expect_out "could not reach AdGuard at http://192.0.2.53:3000"
  expect_no_call "build"
  [ ! -e "$H/.deploy/lock" ] || fail_check "a lock was taken"
  end_case
}

case_27() {
  new_case "a refused AdGuard login says so, and how to replace the password"
  run_update SHIM_ADGUARD=auth
  expect_rc 10
  expect_out "refused the login for user familytime"
  expect_out "init.sh --adguard-new-password"
  expect_no_call "build"
  end_case
}

case_28() {
  new_case "an AdGuard older than the tested version is refused"
  run_update SHIM_ADGUARD_VERSION=v0.107.70
  expect_rc 10
  expect_out "older than v0.107.79"
  expect_no_call "build"
  end_case
}

case_29() {
  new_case "a newer AdGuard series is refused unless the owner opts in"
  run_update SHIM_ADGUARD_VERSION=v0.108.2
  expect_rc 10
  expect_out "newer series than the tested v0.107.79"
  expect_out "ADGUARD_ALLOW_UNTESTED=1"
  expect_no_call "build"
  external_adguard "$H" http://192.0.2.53:3000 0 1
  : > "$C/calls.log"
  run_update SHIM_ADGUARD_VERSION=v0.108.2
  expect_rc 0
  expect_out "note: AdGuard is v0.108.2, a newer series"
  end_case
}

case_30() {
  new_case "a later patch of the tested series deploys, with a note"
  run_update SHIM_ADGUARD_VERSION=v0.107.81
  expect_rc 0
  expect_out "note: AdGuard is v0.107.81, newer than the tested v0.107.79 in the same series"
  end_case
}

case_31() {
  new_case "an install from before the AdGuard choice is told to run init.sh again"
  rm -f "$H/deploy/.state/adguard.env"
  run_update
  expect_rc 10
  expect_out "which AdGuard to use"
  expect_out "Run ./scripts/init.sh again"
  expect_no_call "build"
  end_case
}

case_32() {
  new_case "an adguard.env that would run a command is refused, and runs nothing"
  printf 'ADGUARD_MODE=external\nADGUARD_URL=http://x$(touch %s/pwned)\nADGUARD_USER=familytime\n' "$C" > "$H/deploy/.state/adguard.env"
  run_update
  expect_rc 10
  expect_out "ADGUARD_URL is the address"
  [ ! -e "$C/pwned" ] || fail_check "adguard.env ran a command"
  expect_no_call "build"
  end_case
}

case_33() {
  new_case "a self-signed certificate is trusted only when the owner opts in"
  external_adguard "$H" https://adguard.home.example
  run_update SHIM_ADGUARD=tls
  expect_rc 10
  expect_out "certificate this server does not trust"
  expect_out "ADGUARD_CA=1"
  echo '-----BEGIN CERTIFICATE-----' > "$H/secrets/adguard_ca.pem"
  external_adguard "$H" https://adguard.home.example 1
  : > "$C/calls.log"
  run_update
  expect_rc 0
  expect_call "curl .*--cacert secrets/adguard_ca.pem .*https://adguard.home.example/control/status"
  end_case
}

case_3() {
  new_case "gate failure stops before anything live changes"
  run_update SHIM_FAIL=gate
  expect_rc 14
  expect_no_call "run --rm migrate"
  expect_no_call "up -d api worker"
  [ ! -e "$H/deploy/.state/current" ] || fail_check "state was written"
  expect_no_lock
  end_case
}

case_35() {
  new_case "an image that cannot start under compose.yml's settings stops the deploy before anything live changes (ADR 0030)"
  run_update SHIM_FAIL=startup
  expect_rc 14
  expect_out "cannot start under compose.yml's settings"
  expect_no_call "compose.test.yml up"
  expect_no_call "run --rm migrate"
  expect_no_call "up -d api worker"
  [ ! -e "$H/deploy/.state/current" ] || fail_check "state was written"
  expect_no_lock
  end_case
}

case_4() {
  new_case "real-Postgres test failure stops, and the test project is still removed"
  run_update SHIM_FAIL=pgtests
  expect_rc 15
  expect_call "compose.test.yml down -v"
  expect_no_call "run --rm migrate"
  # restore-test runs only once the other real-Postgres tests have passed.
  expect_no_call "compose.test.yml run --rm restore-test"
  end_case
}

case_39() {
  new_case "a restore into a deployed stack that fails stops the deploy, and the test project is still removed (ADR 0034)"
  run_update SHIM_FAIL=restoretest
  expect_rc 15
  expect_call "compose.test.yml run --rm restore-test"
  expect_later "compose.test.yml run --rm restore-test" "compose.test.yml down -v"
  expect_no_call "run --rm migrate"
  end_case
}

case_40() {
  new_case "settings set in Admin win over the files: AdGuard's address and the kiosk's are Admin's (ADR 0035)"
  old=$(head12 "$H"); set_deployed "$old"
  push_commit
  run_update SHIM_PG_RUNNING=1 "SHIM_ADMIN_ENV=ADGUARD_URL=http://192.0.2.54:3000
LAN_IP=198.51.100.7
KIOSK_HOST_PORT=8280"
  expect_rc 0
  # Read through the version running before this deploy.
  expect_call "cli.js deploy-settings .*IMAGE_TAG=$old"
  expect_out "settings from Admin: ADGUARD_URL LAN_IP KIOSK_HOST_PORT"
  expect_call "curl .*http://192.0.2.54:3000/control/status \[login-on-stdin\]"
  expect_no_call "curl .*http://192.0.2.53:3000"
  grep -q "^LAN_IP=198.51.100.7 KIOSK_HOST_PORT=8280 " "$C/calls.log.env" 2>/dev/null || fail_check "the app was not started with Admin's address: $(cat "$C/calls.log.env" 2>/dev/null)"
  end_case
}

case_41() {
  new_case "an Admin setting not in its expected form is refused, and the file's value is used"
  old=$(head12 "$H"); set_deployed "$old"
  push_commit
  run_update SHIM_PG_RUNNING=1 "SHIM_ADMIN_ENV=ADGUARD_URL=http://192.0.2.54:3000/\$(id)"
  expect_rc 0
  expect_out "Admin setting ADGUARD_URL is not in the expected form"
  expect_call "curl .*http://192.0.2.53:3000/control/status"
  expect_no_call "192.0.2.54"
  end_case
}

case_42() {
  new_case "the ledger and optional services from Admin: Besu switched on starts it, local AI switched off does not start it"
  old=$(head12 "$H"); set_deployed "$old"
  printf 'LEDGER_ADAPTER=postgres\nCOMPOSE_PROFILES=ai-local\n' > "$H/deploy/.state/ledger.env"
  push_commit
  run_update SHIM_PG_RUNNING=1 "SHIM_ADMIN_ENV=LEDGER_ADAPTER=besu
FT_PROFILE_BESU=1
FT_PROFILE_AI=0"
  expect_rc 0
  expect_call "up -d besu"
  expect_no_call "up -d .*ollama"
  grep -q "COMPOSE_PROFILES=ledger-besu" "$C/calls.log.env" 2>/dev/null || fail_check "the app was not started with Admin's profiles: $(cat "$C/calls.log.env" 2>/dev/null)"
  grep -q "LEDGER_ADAPTER=besu" "$C/calls.log.env" 2>/dev/null || fail_check "the app was not started with Admin's ledger: $(cat "$C/calls.log.env" 2>/dev/null)"
  end_case
}

case_43() {
  new_case "with AdGuard's password set in Admin, update.sh leaves the login to the worker, and says so"
  old=$(head12 "$H"); set_deployed "$old"
  push_commit
  run_update SHIM_PG_RUNNING=1 "SHIM_ADMIN_ENV=ADGUARD_PASSWORD_IN_ADMIN=1"
  expect_rc 0
  expect_out "AdGuard's password is set in Admin, so the worker signs in to http://192.0.2.53:3000 after the update"
  expect_no_call "curl .*control/status"
  end_case
}

ALL_ADGUARD="ADGUARD_MODE=external
ADGUARD_URL=http://192.0.2.53:3000
ADGUARD_USER=familytime
ADGUARD_CA=0
ADGUARD_ALLOW_UNTESTED=0"

case_44() {
  new_case "after a good deploy the old settings files move into Admin, and go once all of each is there (ADR 0035)"
  run_update "SHIM_ADMIN_AFTER=LAN_IP=192.0.2.10
$ALL_ADGUARD"
  expect_rc 0
  grep -q "^LAN_IP=192.0.2.10$" "$C/calls.log.import" 2>/dev/null || fail_check "network.env was not handed over: $(cat "$C/calls.log.import" 2>/dev/null)"
  grep -q "^ADGUARD_URL=http://192.0.2.53:3000$" "$C/calls.log.import" 2>/dev/null || fail_check "adguard.env was not handed over"
  expect_later "up -d api worker" "cli.js admin-import"
  [ ! -e "$H/deploy/.state/network.env" ] || fail_check "network.env was not removed"
  [ ! -e "$H/deploy/.state/adguard.env" ] || fail_check "adguard.env was not removed"
  expect_out "deploy/.state/network.env is now in Admin, so it was removed"
  expect_state current "$(head12 "$H")"
  end_case
}

case_45() {
  new_case "a file is kept while any line of it could not move into Admin, and the log names it"
  run_update "SHIM_ADMIN_AFTER=LAN_IP=192.0.2.10
ADGUARD_MODE=external
ADGUARD_URL=http://192.0.2.53:3000"
  expect_rc 0
  [ ! -e "$H/deploy/.state/network.env" ] || fail_check "network.env was not removed"
  [ -s "$H/deploy/.state/adguard.env" ] || fail_check "adguard.env was removed with ADGUARD_USER not in Admin"
  expect_out "kept deploy/.state/adguard.env: ADGUARD_USER could not be moved into Admin"
  end_case
}

case_46() {
  new_case "with everything in Admin, an update needs no settings files at all"
  old=$(head12 "$H"); set_deployed "$old"
  rm -f "$H/deploy/.state/network.env" "$H/deploy/.state/adguard.env"
  push_commit
  run_update SHIM_PG_RUNNING=1 "SHIM_ADMIN_ENV=LAN_IP=192.0.2.10
$ALL_ADGUARD"
  expect_rc 0
  expect_call "curl .*http://192.0.2.53:3000/control/status"
  grep -q "^LAN_IP=192.0.2.10 " "$C/calls.log.env" 2>/dev/null || fail_check "the app was not started with Admin's address"
  end_case
}

case_5() {
  new_case "a dump that cannot be read back stops before migrating, and is deleted"
  set_deployed "aaaaaaaaaaaa"
  run_update SHIM_PG_RUNNING=1 SHIM_FAIL=dump
  expect_rc 16
  expect_out "could not be read back with pg_restore --list"
  expect_no_call "run --rm migrate"
  ! ls "$H"/backups/pre-deploy/*.dump > /dev/null 2>&1 || fail_check "the bad dump was kept"
  end_case
}

case_36() {
  new_case "a first deploy over an empty running database snapshots its tiny dump and goes on (ADR 0031)"
  # As on the server: a database left running with no tables, whose pg_dump 18 dump is 904 bytes.
  run_update SHIM_PG_RUNNING=1 SHIM_PG_TABLES=0 SHIM_DUMP_BYTES=904
  expect_rc 0
  expect_call "exec -T postgres pg_restore --list"
  expect_out "dumped 904 bytes to backups/pre-deploy/.*: 0 tables, read back"
  ls "$H"/backups/pre-deploy/*.dump > /dev/null 2>&1 || fail_check "the snapshot of the empty database was not kept"
  expect_call "run --rm migrate"
  expect_state current "$(head12 "$H")"
  end_case
}

case_37() {
  new_case "a dump that reads back but is missing tables stops before migrating, and is deleted (ADR 0031)"
  run_update SHIM_PG_RUNNING=1 SHIM_PG_TABLES=40 SHIM_DUMP_TABLES=39
  expect_rc 16
  expect_out "the dump lists 39 tables, but the database has 40"
  expect_no_call "run --rm migrate"
  ! ls "$H"/backups/pre-deploy/*.dump > /dev/null 2>&1 || fail_check "the incomplete dump was kept"
  end_case
}

case_38() {
  new_case "the server's state now: a migrated schema with no rows snapshots and deploys (ADR 0031)"
  set_deployed "aaaaaaaaaaaa"
  run_update SHIM_PG_RUNNING=1 SHIM_PG_TABLES=40 SHIM_DUMP_BYTES=60000
  expect_rc 0
  expect_out "dumped 60000 bytes to backups/pre-deploy/.*: 40 tables, read back"
  expect_call "run --rm migrate"
  end_case
}

case_6() {
  new_case "migration failure leaves the running version alone"
  set_deployed "aaaaaaaaaaaa"
  run_update SHIM_FAIL=migrate
  expect_rc 17
  expect_no_call "up -d api worker"
  expect_state current "aaaaaaaaaaaa"
  end_case
}

case_7() {
  new_case "unhealthy new version rolls back to the previous tag"
  set_deployed "aaaaaaaaaaaa"
  tag=$(head12 "$H")
  run_update SHIM_FAIL=up-new
  expect_rc 21
  expect_call "up -d api worker .*IMAGE_TAG=aaaaaaaaaaaa"
  expect_call "image rm family-time:$tag family-time:test-$tag"
  expect_state current "aaaaaaaaaaaa"
  expect_out "ROLLED BACK"
  expect_no_lock
  end_case
}

case_8() {
  new_case "a failed rollback says the site is down"
  set_deployed "aaaaaaaaaaaa"
  run_update SHIM_FAIL=up-new,up-rollback
  expect_rc 22
  expect_out "ROLLBACK FAILED"
  end_case
}

case_9() {
  new_case "an unhealthy first deploy stops the stack"
  run_update SHIM_FAIL=up-new
  expect_rc 23
  expect_call "compose -f deploy/compose.yml stop api worker"
  [ ! -e "$H/deploy/.state/current" ] || fail_check "state was written"
  end_case
}

case_10() {
  new_case "a /version that names another commit rolls back"
  set_deployed "aaaaaaaaaaaa"
  run_update SHIM_FAIL=version
  expect_rc 21
  expect_out "does not report"
  end_case
}

case_11() {
  new_case "a second deploy is refused while one holds the lock, and the lock is left alone"
  mkdir -p "$H/.deploy/lock"; echo "pid 1" > "$H/.deploy/lock/owner"
  run_update
  expect_rc 11
  [ "$(cat "$H/.deploy/lock/owner" 2>/dev/null)" = "pid 1" ] || fail_check "the other deploy's lock was touched"
  expect_no_call "build"
  end_case
}

case_12() {
  new_case "local changes are refused before the lock is taken"
  echo dirty >> "$H/deploy/compose.yml"
  run_update
  expect_rc 10
  expect_out "local changes"
  [ ! -e "$H/.deploy/lock" ] || fail_check "a lock was taken"
  end_case
}

case_13() {
  new_case "a detached HEAD is refused"
  git -C "$H" checkout -q --detach
  run_update
  expect_rc 10
  expect_out "detached HEAD"
  end_case
}

case_14() {
  new_case "missing secrets are refused"
  rm -rf "$H/secrets"
  run_update
  expect_rc 10
  expect_out "init.sh"
  end_case
}

case_22() {
  new_case "an install from before AdGuard is told to run init.sh again"
  rm -f "$H/secrets/adguard_password"
  run_update
  expect_rc 10
  expect_out "Run ./scripts/init.sh again"
  expect_no_call "build"
  end_case
}

case_23() {
  new_case "an install from before alerts is told to run init.sh again"
  rm -f "$H/secrets/vapid_private.pem"
  run_update
  expect_rc 10
  expect_out "Run ./scripts/init.sh again"
  expect_no_call "build"
  end_case
}

case_15() {
  new_case "a missing proxy network is refused, with the command to create it"
  run_update SHIM_FAIL=nonet
  expect_rc 10
  expect_out "docker network create proxy_net"
  end_case
}

case_16() {
  new_case "TERM during the build stops, releases the lock and changes nothing"
  (cd "$H" && exec env PATH="$SHIMS:$PATH" SHIM_LOG="$C/calls.log" SHIM_SLOW=build bash scripts/update.sh -f > "$C/out.log" 2>&1) &
  pid=$!
  for _ in $(seq 1 600); do grep -q "build --build-arg" "$C/calls.log" 2>/dev/null && break; sleep 0.2; done
  # $pid is update.sh itself (the subshell execs it), so the signal reaches its trap.
  kill -TERM "$pid" 2>/dev/null
  RC=0; wait "$pid" || RC=$?
  expect_rc 143
  expect_no_call "run --rm migrate"
  expect_no_lock
  end_case
}

case_17() {
  new_case "a pull that changes update.sh runs the new script, once"
  push_commit "scripts/update.sh" "# a change to the deploy script"
  run_update
  expect_rc 0
  expect_out "running the new version"
  [ "$(grep -c '3/11 pull' "$C/out.log")" = 2 ] || fail_check "expected the pull step twice (old script, then new)"
  [ "$(grep -c 'skipping pull' "$C/out.log")" = 1 ] || fail_check "the new script pulled again"
  expect_no_lock
  end_case
}

case_18() {
  new_case "the drill builds a never-ready image under its own tag and rolls back"
  tag=$(head12 "$H"); set_deployed "$tag"
  run_update FT_DRILL=1 FT_NO_PULL=1 SHIM_FAIL=up-new
  expect_rc 21
  expect_call "build-arg FT_DRILL_UNREADY=1 -t family-time:$tag-drill"
  expect_state current "$tag"
  end_case
}

case_19() {
  new_case "a good deploy prunes every image except current and previous"
  set_deployed "aaaaaaaaaaaa"
  tag=$(head12 "$H")
  run_update SHIM_IMAGES="$tag aaaaaaaaaaaa bbbbbbbbbbbb test-$tag"
  expect_rc 0
  expect_call "image rm family-time:bbbbbbbbbbbb"
  expect_call "image rm family-time:test-$tag"
  expect_no_call "image rm family-time:aaaaaaaaaaaa"
  expect_no_call "image rm family-time:$tag "
  # ADR 0028: unused layers, and build cache untouched for a week, after the old tags; never volumes.
  expect_call "image prune --force"
  expect_call "builder prune --force --filter until=168h"
  expect_no_call "volume (rm|prune)|system prune"
  end_case
}

case_20() {
  new_case "a branch with no upstream is refused, with the command to fix it"
  git -C "$H" checkout -q -b local-only
  run_update
  expect_rc 10
  expect_out "does not track origin/local-only"
  expect_no_call "build"
  end_case
}

case_21() {
  new_case "a phase branch deploys from its own origin branch"
  "${GIT[@]}" -C "$C/seed" push -q "$C/origin.git" HEAD:phase-1
  git -C "$H" fetch -q origin
  git -C "$H" checkout -q -b phase-1 --track origin/phase-1
  push_commit_to phase-1
  run_update
  expect_rc 0
  [ "$(git -C "$H" rev-parse HEAD)" = "$(git -C "$C/origin.git" rev-parse phase-1)" ] || fail_check "the server is not at origin/phase-1"
  expect_state current "$(head12 "$H")"
  end_case
}

case_34() {
  new_case "moving to an external AdGuard removes the bundled one from before"
  run_update SHIM_OLD_ADGUARD=1
  expect_rc 0
  expect_call "rm -f oldadguard0"
  expect_out "removing the bundled AdGuard from before"
  expect_out "warning: http://192.0.2.53:3000 is plain http"
  end_case
}

ALL_CASES=$(seq 1 46)
# FT_CASES="6 7 8" runs only those cases. On the Windows laptop a full run can exhaust the process
# table, so run it there in batches; on Linux run all of them.
SELECTED=${FT_CASES:-$ALL_CASES}
expected=0
for n in $SELECTED; do
  expected=$((expected + 1))
  "case_$n"
done

total=$((passed + failed))
echo
# Floor: if the cases stop running (a typo above, an early exit), say so rather than pass on nothing.
if [ "$total" -ne "$expected" ] || [ "$total" -lt 1 ]; then
  echo "verify-deploy: $total cases ran, expected $expected. Refusing to pass."
  exit 2
fi
if [ "$failed" -gt 0 ]; then
  echo "verify-deploy: $failed of $total cases FAILED"
  exit 1
fi
echo "verify-deploy: all $total selected cases passed (cases: $(echo $SELECTED))"
