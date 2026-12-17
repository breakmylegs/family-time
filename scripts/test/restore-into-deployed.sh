#!/usr/bin/env bash
# restore.sh --live into a stack that is already deployed (ADR 0034), against real Postgres 18, with
# the real pg_dump and pg_restore and the same functions restore.sh uses (scripts/lib/backup-lib.sh).
# Runs in the test project's restore-test service (deploy/compose.test.yml), which update.sh starts
# after the other real-Postgres tests. Everything it makes is in the test project's throwaway
# Postgres, which is removed afterwards.
#
# A freshly deployed stack's database already holds what the worker makes at its first start,
# pg-boss's partitioned job table among it. The target here is made the same way: the schema pg-boss
# 12 creates (a list-partitioned pgboss.job with a primary key, and its pgboss.job_common partition,
# which inherits the key), plus a few app tables, before the backup goes in.
set -uo pipefail
# shellcheck source=../lib/backup-lib.sh
. /scripts/lib/backup-lib.sh

export PGHOST=${PGHOST:-postgres} PGUSER=${PGUSER:-family_time} PGPASSWORD=${PGPASSWORD:-throwaway}
pg_admin() { psql -d postgres -v ON_ERROR_STOP=1 -At -c "$1"; }
pg_restore_into() { pg_restore -d "$1" --no-owner --exit-on-error --single-transaction; }
q() { psql -d "$1" -v ON_ERROR_STOP=1 -At -c "$2"; }

passed=0
failed=0
check() {
  if eval "$2"; then passed=$((passed + 1)); echo "  PASS  $1"; else failed=$((failed + 1)); echo "  FAIL  $1"; fi
}

for i in $(seq 1 60); do pg_isready -q -d postgres && break; sleep 1; done

# What pg-boss and the app make, with rows that say which database they came from.
make_stack() {
  local db=$1 who=$2
  # The label goes into SQL as it is: an apostrophe would end its string (9 December).
  [[ "$who" != *"'"* ]] || { echo "make_stack: no apostrophes in a label: $who" >&2; exit 2; }
  pg_admin "drop database if exists $db with (force)" > /dev/null
  pg_admin "create database $db" > /dev/null
  q "$db" "create schema pgboss;
    create table pgboss.job (name text not null, id uuid not null default gen_random_uuid(), state text not null default 'created', data jsonb, primary key (name, id)) partition by list (name);
    create table pgboss.job_common partition of pgboss.job default;
    create table households (id uuid primary key default gen_random_uuid(), name text not null);
    create table people (id uuid primary key default gen_random_uuid(), household_id uuid references households(id), display_name text not null);
    insert into households (name) values ('$who');
    insert into people (household_id, display_name) select id, 'Alex' from households;
    insert into pgboss.job (name, data) values ('heartbeat', '{\"from\": \"$who\"}');" > /dev/null
}

echo "restore-into-deployed: restore.sh --live's database steps, on real Postgres"
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT

make_stack backup_source "the backed-up family"
q backup_source "insert into people (household_id, display_name) select id, 'Sam' from households" > /dev/null
pg_dump -d backup_source --format=custom > "$dir/backup.dump"

# 1. The fault, pinned: the old way into a deployed stack fails, and changes nothing.
make_stack family_time "the new server, still empty"
old=$(pg_restore -d family_time --clean --if-exists --no-owner --exit-on-error --single-transaction < "$dir/backup.dump" 2>&1)
old_rc=$?
check "the old pg_restore --clean into a deployed stack fails" '[ "$old_rc" != 0 ]'
check "  ...with the error from the new server" '[[ "$old" == *"cannot drop inherited constraint"* ]]'
check "  ...and changes nothing" '[ "$(q family_time "select name from households")" = "the new server, still empty" ]'

# 2. The new way: into a database of its own, then swapped in.
restore_into_new "$dir/backup.dump" family_time
new_rc=$?
check "the backup restores into family_time_restoring" '[ "$new_rc" = 0 ] && [ "$(q family_time_restoring "select count(*) from people")" = 2 ]'
check "  ...while the live database is untouched" '[ "$(q family_time "select name from households")" = "the new server, still empty" ]'
# Something still connected to the live database, as a forgotten psql would be.
psql -d family_time -c "select pg_sleep(60)" > /dev/null 2>&1 &
holder=$!
sleep 1
swap_in family_time
swap_rc=$?
kill "$holder" 2>/dev/null
check "swap_in replaces the live database, even with a connection open to it" '[ "$swap_rc" = 0 ]'
check "  ...which now holds the backup" '[ "$(q family_time "select name from households")" = "the backed-up family" ] && [ "$(q family_time "select count(*) from people")" = 2 ]'
check "  ...pg-boss's partitioned job table and its rows included" '[ "$(q family_time "select count(*) from pgboss.job_common")" = 1 ] && [ "$(q family_time "select relkind from pg_class where relname = '"'"'job'"'"' and relnamespace = '"'"'pgboss'"'"'::regnamespace")" = p ]'
check "  ...and leaves no restoring or replaced database behind" '[ "$(pg_admin "select count(*) from pg_database where datname in ('"'"'family_time_restoring'"'"', '"'"'family_time_replaced'"'"')")" = 0 ]'

# 3. A backup that does not restore leaves the live database as it was, and nothing behind.
make_stack family_time "the live family"
head -c 4096 "$dir/backup.dump" > "$dir/broken.dump"
restore_into_new "$dir/broken.dump" family_time 2> /dev/null
broken_rc=$?
check "a broken backup fails with 40" '[ "$broken_rc" = 40 ]'
check "  ...leaves the live database as it was" '[ "$(q family_time "select name from households")" = "the live family" ]'
check "  ...and no restoring database behind" '[ "$(pg_admin "select count(*) from pg_database where datname = '"'"'family_time_restoring'"'"'")" = 0 ]'

echo "restore-into-deployed: $passed of $((passed + failed)) passed"
[ "$failed" = 0 ]
