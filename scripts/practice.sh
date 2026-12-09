#!/usr/bin/env bash
# The practice family (ADR 0033), through ./scripts/ft.sh practice:
#
#   ./scripts/ft.sh practice start [--hours N]   a fresh practice family, for N hours (3; 1 to 12),
#                                                 and the link to open on each phone or tablet
#   ./scripts/ft.sh practice stop                 ends it now and deletes its database
#   ./scripts/ft.sh practice status               whether it is on, and until when
#   ./scripts/ft.sh practice sync                 does what Admin asked (start or stop), for the
#                                                 timer that runs it every minute (ADR 0035)
#
# Needs deploy/.state/practice.env with PRACTICE_ORIGIN=https://<the practice hostname>, the site
# deploy/caddy/family-time-practice.caddy serves. Touches only the practice service and its own
# database: never the live api, worker, AdGuard or the family's database.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

DB=family_time_practice
dc() { docker compose --env-file deploy/.state/image.env -f deploy/compose.yml "$@"; }
sql() { dc exec -T postgres psql -U family_time -d postgres -v ON_ERROR_STOP=1 -At -c "$1"; }

cmd=${1:-}
shift || true

load_env() {
  local env=deploy/.state/practice.env
  # shellcheck source=lib/deploy-lib.sh
  . scripts/lib/deploy-lib.sh
  # Set in Admin (ADR 0035), ft.sh passes them on in FT_ADMIN_ENV, and the file is not needed.
  if [ ! -s "$env" ] && admin_has PRACTICE_ORIGIN; then
    admin_overlay PRACTICE_ORIGIN PRACTICE_KIOSK_PORT PRACTICE_KIOSK_PUBLIC_URL
    : "${LAN_IP:?LAN_IP comes from Admin, under Network and addresses}"
    return 0
  fi
  if [ ! -s "$env" ]; then
    echo "practice: Family time doesn't know the practice family's web address yet. Set it in Admin, under Practice family, and add deploy/caddy/family-time-practice.caddy to Caddy." >&2
    exit 1
  fi
  # Only these settings, checked before the shell reads the file.
  if grep -Evq '^(#.*|PRACTICE_ORIGIN=https://[a-z0-9.-]+(:[0-9]{1,5})?|PRACTICE_KIOSK_PORT=[0-9]{2,5}|PRACTICE_KIOSK_PUBLIC_URL=http://[A-Za-z0-9.-]+(:[0-9]{2,5})?|)$' "$env"; then
    echo "practice: deploy/.state/practice.env may only hold PRACTICE_ORIGIN=https://<hostname>, PRACTICE_KIOSK_PORT=<port> and PRACTICE_KIOSK_PUBLIC_URL=http://<the address people open>." >&2
    exit 1
  fi
  grep -q '^PRACTICE_ORIGIN=' "$env" || { echo "practice: deploy/.state/practice.env has no PRACTICE_ORIGIN." >&2; exit 1; }
  set -a
  # shellcheck source=/dev/null
  . "$env"
  set +a
  admin_overlay PRACTICE_ORIGIN PRACTICE_KIOSK_PORT PRACTICE_KIOSK_PUBLIC_URL
  : "${LAN_IP:?LAN_IP comes from Admin, under Network and addresses}"
}

drop_db() { sql "drop database if exists $DB with (force)" > /dev/null; }

case $cmd in
  start)
    hours=3
    while [ $# -gt 0 ]; do
      case $1 in
        --hours) hours=${2:-}; shift 2 ;;
        *) echo "practice: unknown option $1" >&2; exit 2 ;;
      esac
    done
    [[ "$hours" =~ ^([1-9]|1[0-2])$ ]] || { echo "practice: --hours takes 1 to 12" >&2; exit 2; }
    load_env
    [ -n "$(dc ps --status running -q postgres 2>/dev/null)" ] || { echo "practice: Postgres is not running. Run ./scripts/update.sh first." >&2; exit 1; }
    # A fresh family every time: the old one, if any, goes first.
    dc rm --stop --force practice > /dev/null 2>&1 || true
    drop_db
    sql "create database $DB" > /dev/null
    key=$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')
    ends=$(date -u -d "+$hours hours" +%Y-%m-%dT%H:%M:%SZ)
    export PRACTICE_KEY_SHA256 PRACTICE_ENDS_AT
    PRACTICE_KEY_SHA256=$(printf '%s' "$key" | sha256sum | cut -d' ' -f1)
    PRACTICE_ENDS_AT=$ends
    # Only this service: --no-deps, so nothing live is touched.
    if ! dc up -d --no-deps --wait practice; then
      echo "practice: it did not start. Its log follows." >&2
      dc logs --no-color practice >&2 || true
      dc rm --stop --force practice > /dev/null 2>&1 || true
      drop_db || true
      exit 1
    fi
    echo "The practice family is ready until $(TZ=Europe/London date -d "$ends" +%H:%M) (London time)."
    echo
    echo "On each phone or tablet that should be a parent, open:"
    echo "  $PRACTICE_ORIGIN/practice/enter?key=$key"
    echo
    echo "For a child, open the practice kiosk on the home Wi-Fi:"
    echo "  ${PRACTICE_KIOSK_PUBLIC_URL:-http://$LAN_IP:${PRACTICE_KIOSK_PORT:-8181}}"
    echo "and pair it with a code from Settings, signed in as Mum."
    echo
    echo "The link works only until this practice ends. ./scripts/ft.sh practice stop ends it now."
    ;;
  stop)
    dc rm --stop --force practice > /dev/null 2>&1 || true
    drop_db
    echo "The practice family has stopped, and its database is gone."
    ;;
  sync)
    # What Admin asked for (ADR 0035), done here, and how it went recorded for Admin to show. Run
    # every minute by family-time-practice.timer. Does nothing when nothing was asked.
    cli() { dc run --rm --no-deps -T api node apps/api/dist/cli.js "$@"; }
    req=$(cli practice-request < /dev/null 2>/dev/null || true)
    json() { local s=${1//\\/\\\\}; s=${s//\"/\\\"}; printf '"%s"' "$s"; }
    report() { cli practice-state 2>/dev/null; }
    case $req in
      start\ *)
        hours=${req#start }
        [[ "$hours" =~ ^([1-9]|1[0-2])$ ]] || hours=3
        if out=$(bash "$0" start --hours "$hours" 2>&1); then
          link=$(printf '%s\n' "$out" | sed -nE 's#^  (https://[A-Za-z0-9.:-]+/practice/enter\?key=[A-Za-z0-9_-]+)$#\1#p' | head -n 1)
          kiosk=$(printf '%s\n' "$out" | sed -nE 's#^  (http://[A-Za-z0-9.:-]+)$#\1#p' | head -n 1)
          until=$(date -u -d "+$hours hours" +%Y-%m-%dT%H:%M:%SZ)
          printf '{"status":"on","until":"%s","link":%s,"kioskUrl":%s}' "$until" "$(json "$link")" "$(json "$kiosk")" | report
          echo "practice: started for $hours hours, as asked in Admin"
        else
          # Plain words only, and not too many, back to Admin.
          problem=$(printf '%s' "$out" | tail -n 3 | tr -cd '[:print:]\n' | tr '\n' ' ' | cut -c1-300)
          printf '{"status":"failed","problem":%s}' "$(json "$problem")" | report
          echo "practice: could not start, as asked in Admin: $problem" >&2
          exit 1
        fi
        ;;
      stop)
        bash "$0" stop
        printf '{"status":"off"}' | report
        ;;
      *) ;;
    esac
    ;;
  status)
    if [ -n "$(dc ps --status running -q practice 2>/dev/null)" ]; then
      echo "on: $(dc exec -T practice sh -c 'echo "until $PRACTICE_ENDS_AT (UTC)"' 2>/dev/null || echo running)"
    else
      echo "off"
    fi
    ;;
  *)
    echo "practice: use start [--hours N], stop, status or sync (./scripts/ft.sh practice start)" >&2
    exit 2
    ;;
esac
