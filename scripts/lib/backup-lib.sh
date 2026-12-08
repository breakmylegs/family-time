# Helpers for scripts/backup.sh and scripts/restore.sh. Sourced, never run.
# shellcheck shell=bash

# The project name for restore drills, given on every call so COMPOSE_PROJECT_NAME can never point
# a drill at the live stack.
readonly DRILL_PROJECT=family-time-restore

# Reads deploy/.state/backup.env without running it: only BACKUP_REPO and BACKUP_KEYS_REPO, each a
# path or restic URL of safe characters. Anything else is refused, so the file can never run a
# command, even as root at 02:30.
load_backup_env() {
  local file=${1:-deploy/.state/backup.env} key value
  BACKUP_REPO=""
  BACKUP_KEYS_REPO=""
  [ -s "$file" ] || return 1
  while IFS='=' read -r key value || [ -n "$key" ]; do
    case $key in
      '' | '#'*) continue ;;
      BACKUP_REPO | BACKUP_KEYS_REPO) ;;
      *) echo "$file may only hold BACKUP_REPO= and BACKUP_KEYS_REPO= (docs/setup/backup.md)" >&2; return 2 ;;
    esac
    if ! [[ "$value" =~ ^[A-Za-z0-9_./:@%+=-]+$ ]]; then
      echo "$file: $key has characters that are not allowed. Use a plain path or a restic URL" >&2
      return 2
    fi
    printf -v "$key" '%s' "$value"
  done < "$file"
  [ -n "$BACKUP_REPO" ] && [ -n "$BACKUP_KEYS_REPO" ] || { echo "$file needs BACKUP_REPO and BACKUP_KEYS_REPO" >&2; return 2; }
}

# The address people open for a kiosk (ADR 0034): http, a host name or IPv4 address, an optional port.
readonly KIOSK_URL_PATTERN='http://[A-Za-z0-9.-]+(:[0-9]{2,5})?'

# ---- Restoring the database into a stack that is already running (ADR 0034).
# The caller defines pg_admin SQL (psql on the postgres database, one statement, failing on error) and
# pg_restore_into DATABASE (pg_restore of standard input into DATABASE, as one transaction). The
# backup goes into a database of its own, never over the live one, so nothing has to be dropped
# first: pg_restore --clean cannot drop the partitioned tables pg-boss makes at the worker's first
# start ("cannot drop inherited constraint"). Only once it is restored, and checked, is it swapped in.

# restore_into_new DUMP DB: DB_restoring, fresh, with the dump in it. 40 and nothing left over if not.
restore_into_new() {
  local dump=$1 new=${2}_restoring
  pg_admin "drop database if exists $new with (force)" > /dev/null || return 40
  pg_admin "create database $new" > /dev/null || return 40
  if ! pg_restore_into "$new" < "$dump"; then
    pg_admin "drop database if exists $new with (force)" > /dev/null || true
    return 40
  fi
}

# swap_in DB: DB_restoring becomes DB, and the old DB is dropped (the caller kept a dump of it).
# Anything still connected to DB is ended first, so the rename cannot be refused.
swap_in() {
  local db=$1 i
  pg_admin "drop database if exists ${db}_replaced with (force)" > /dev/null || return 40
  for i in 1 2 3 4 5; do
    pg_admin "select pg_terminate_backend(pid) from pg_stat_activity where datname = '$db' and pid <> pg_backend_pid()" > /dev/null || true
    pg_admin "alter database $db rename to ${db}_replaced" > /dev/null && break
    [ "$i" = 5 ] && return 40
    sleep 1
  done
  if ! pg_admin "alter database ${db}_restoring rename to $db" > /dev/null; then
    # Put the old one back rather than leave the stack without a database.
    pg_admin "alter database ${db}_replaced rename to $db" > /dev/null || true
    return 40
  fi
  pg_admin "drop database ${db}_replaced with (force)" > /dev/null || true
}

# drop_new DB: removes DB_restoring after a failed check.
drop_new() { pg_admin "drop database if exists ${1}_restoring with (force)" > /dev/null || true; }

# A restored state file is only kept if it is one of the known shapes.
state_file_ok() {
  local file=$1
  case $(basename "$file") in
    backup.env) load_backup_env "$file" 2>/dev/null ;;
    network.env) grep -Eq '^LAN_IP=[0-9]{1,3}(\.[0-9]{1,3}){3}$' "$file" && ! grep -Evq "^(LAN_IP=[0-9.]+|KIOSK_HOST_PORT=[0-9]{2,5}|KIOSK_PUBLIC_URL=$KIOSK_URL_PATTERN|#.*|)$" "$file" ;;
    practice.env) ! grep -Evq "^(#.*|PRACTICE_ORIGIN=https://[a-z0-9.-]+(:[0-9]{1,5})?|PRACTICE_KIOSK_PORT=[0-9]{2,5}|PRACTICE_KIOSK_PUBLIC_URL=$KIOSK_URL_PATTERN|)$" "$file" ;;
    ledger.env) ! grep -Evq '^(#.*|LEDGER_ADAPTER=(postgres|besu)|COMPOSE_PROFILES=(ledger-besu|ai-local|ledger-besu,ai-local)|)$' "$file" ;;
    adguard.env) load_adguard_env "$file" 2>/dev/null ;;
    image.env) ! grep -Evq '^(#.*|IMAGE_TAG=[0-9a-f]{7,40}(-drill)?|)$' "$file" ;;
    ledger-admin.env) ! grep -Evq '^(#.*|LEDGER_ADMIN_USED=[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z|)$' "$file" ;;
    *) return 1 ;;
  esac
}
