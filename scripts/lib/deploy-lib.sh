# Helpers for scripts/update.sh. Sourced, never run.
# shellcheck shell=bash

# Exit codes. Each failure has its own, so a log line or a monitoring check can tell them apart.
readonly EXIT_OK=0
readonly EXIT_PREFLIGHT=10      # not ready to deploy (wrong branch, dirty tree, no secrets, no Docker)
readonly EXIT_LOCKED=11         # another deploy is running
readonly EXIT_PULL=12           # could not fast-forward to origin
readonly EXIT_BUILD=13          # an image failed to build
readonly EXIT_GATE=14           # the gate failed: the tests, or the image's start-up check. Nothing live changed
readonly EXIT_PGTESTS=15        # the real-Postgres tests failed. Nothing live changed
readonly EXIT_SNAPSHOT=16       # the pre-deploy database dump failed or was too small
readonly EXIT_MIGRATE=17        # a migration failed. The running version is untouched
readonly EXIT_ROLLED_BACK=21    # the new version was not healthy; the previous one is running again
readonly EXIT_ROLLBACK_FAILED=22  # ... and the rollback failed too. The site is down
readonly EXIT_FIRST_FAILED=23   # first deploy was not healthy; nothing to roll back to, stack stopped
readonly EXIT_INTERRUPTED_INT=130
readonly EXIT_INTERRUPTED_TERM=143

exit_meaning() {
  case $1 in
    0) echo "deployed" ;;
    10) echo "preflight failed, nothing changed" ;;
    11) echo "another deploy is running, nothing changed" ;;
    12) echo "pull failed, nothing changed" ;;
    13) echo "build failed, nothing changed" ;;
    14) echo "gate failed (the tests, or the image's start-up check), nothing changed" ;;
    15) echo "real-Postgres tests failed, nothing changed" ;;
    16) echo "pre-deploy database dump failed, nothing changed" ;;
    17) echo "migration failed, the running version is untouched" ;;
    21) echo "new version unhealthy, ROLLED BACK to the previous version" ;;
    22) echo "new version unhealthy and the ROLLBACK FAILED. The site is down" ;;
    23) echo "first deploy unhealthy, nothing to roll back to, stack stopped" ;;
    130|143) echo "interrupted" ;;
    *) echo "unexpected exit" ;;
  esac
}

# Logs go to the terminal and to the run's log file. Command output goes to the log file only,
# and its tail is shown when a step fails.
log() {
  local line
  line="$(date -u +%Y-%m-%dT%H:%M:%SZ) update: $*"
  printf '%s\n' "$line"
  [ -n "${FT_LOG:-}" ] && printf '%s\n' "$line" >> "$FT_LOG"
  return 0
}

# run_logged CMD...: runs a command with its output in the log file. Returns its exit code.
run_logged() {
  local rc=0
  printf '\n$ %s\n' "$*" >> "$FT_LOG"
  "$@" >> "$FT_LOG" 2>&1 || rc=$?
  if [ "$rc" -ne 0 ]; then
    log "command failed (exit $rc): $*"
    log "last lines of $FT_LOG:"
    tail -n 25 "$FT_LOG" | sed 's/^/    /'
  fi
  return "$rc"
}

# Which AdGuard Family time uses (ADR 0022). Keep in step with TESTED_VERSION in
# packages/adguard-client/src/version.ts; a test checks they match.
ADGUARD_TESTED=0.107.79
readonly BUNDLED_ADGUARD_URL=http://adguard:3000

# Reads deploy/.state/adguard.env without running it, like backup.env: only these keys, each in a
# known shape, so the file can never run a command.
#   ADGUARD_MODE=external|bundled  ADGUARD_URL=http(s)://host[:port]  ADGUARD_USER=name
#   ADGUARD_CA=0|1 (trust secrets/adguard_ca.pem, for AdGuard only)  ADGUARD_ALLOW_UNTESTED=0|1
# Sets those, and ADGUARD_CA_FILE, the certificate's path inside the containers, which only the
# AdGuard client uses. Returns 1 when there is no file, 2 when it is wrong.
load_adguard_env() {
  local file=${1:-deploy/.state/adguard.env} key value
  ADGUARD_MODE="" ADGUARD_URL="" ADGUARD_USER="" ADGUARD_CA=0 ADGUARD_ALLOW_UNTESTED=0 ADGUARD_CA_FILE=""
  # Set in Admin (ADR 0035), the file is not needed; when both are there, Admin wins.
  if [ ! -s "$file" ]; then
    admin_has ADGUARD_MODE || return 1
    file=/dev/null
  fi
  while IFS='=' read -r key value || [ -n "$key" ]; do
    case $key in
      '' | '#'*) continue ;;
      ADGUARD_MODE) [[ "$value" =~ ^(external|bundled)$ ]] || { echo "$file: ADGUARD_MODE is external or bundled" >&2; return 2; } ;;
      ADGUARD_URL) [[ "$value" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?/?$ ]] || { echo "$file: ADGUARD_URL is the address of AdGuard's web page, like http://192.168.1.2:3000 or https://adguard.home.example (no path)" >&2; return 2; } ;;
      ADGUARD_USER) [[ "$value" =~ ^[A-Za-z0-9._@-]{1,64}$ ]] || { echo "$file: ADGUARD_USER may hold letters, digits and . _ @ - only" >&2; return 2; } ;;
      ADGUARD_CA | ADGUARD_ALLOW_UNTESTED) [[ "$value" =~ ^[01]$ ]] || { echo "$file: $key is 0 or 1" >&2; return 2; } ;;
      *) echo "$file may only hold ADGUARD_MODE, ADGUARD_URL, ADGUARD_USER, ADGUARD_CA and ADGUARD_ALLOW_UNTESTED (docs/setup/network.md)" >&2; return 2 ;;
    esac
    printf -v "$key" '%s' "$value"
  done < "$file"
  admin_overlay ADGUARD_MODE ADGUARD_URL ADGUARD_USER ADGUARD_CA ADGUARD_ALLOW_UNTESTED
  [ -n "$ADGUARD_MODE" ] && [ -n "$ADGUARD_URL" ] && [ -n "$ADGUARD_USER" ] || { echo "AdGuard needs its mode, address and user: set them in Admin, under Blocking" >&2; return 2; }
  ADGUARD_URL=${ADGUARD_URL%/}
  if [ "$ADGUARD_MODE" = bundled ] && [ "$ADGUARD_URL" != "$BUNDLED_ADGUARD_URL" ]; then
    echo "$file: the bundled AdGuard is always at $BUNDLED_ADGUARD_URL" >&2
    return 2
  fi
  if [ "$ADGUARD_CA" = 1 ]; then
    [[ "$ADGUARD_URL" == https://* ]] || { echo "$file: ADGUARD_CA=1 is only for an https ADGUARD_URL" >&2; return 2; }
    [ -s secrets/adguard_ca.pem ] || { echo "$file: ADGUARD_CA=1, but secrets/adguard_ca.pem is empty. Put AdGuard's certificate there (docs/setup/network.md)" >&2; return 2; }
    ADGUARD_CA_FILE=/run/app-secrets/adguard_ca.pem
  fi
  return 0
}

# ---- Settings set in the app's Admin (ADR 0035).
# Read once through the deployed image's CLI, checked line by line against the same shapes the state
# files must have, then kept in FT_ADMIN_ENV (exported, so ft.sh's practice.sh sees it too). They are
# laid over the files' values, so Admin wins and the files are only the fallback. Never written to disk.
ADMIN_LINE='^(LAN_IP=[0-9]{1,3}(\.[0-9]{1,3}){3}|KIOSK_HOST_PORT=[0-9]{4,5}|ADGUARD_MODE=(external|bundled)|ADGUARD_URL=https?://[A-Za-z0-9.-]+(:[0-9]{2,5})?|ADGUARD_USER=[A-Za-z0-9._@-]{1,64}|ADGUARD_CA=[01]|ADGUARD_ALLOW_UNTESTED=[01]|PRACTICE_ORIGIN=https://[a-z0-9.-]+(:[0-9]{1,5})?|PRACTICE_KIOSK_PORT=[0-9]{4,5}|PRACTICE_KIOSK_PUBLIC_URL=http://[A-Za-z0-9.-]+(:[0-9]{2,5})?|LEDGER_ADAPTER=(postgres|besu)|FT_PROFILE_BESU=[01]|FT_PROFILE_AI=[01]|ADGUARD_PASSWORD_IN_ADMIN=1|KIOSK_PUBLIC_URL=http://[A-Za-z0-9.-]+(:[0-9]{2,5})?|BACKUP_REPO=[A-Za-z0-9_./:@%+=-]+|BACKUP_KEYS_REPO=[A-Za-z0-9_./:@%+=-]+)$'

# admin_settings_read TAG: what Admin holds, through TAG's image, while Postgres runs. Nothing, and no
# error, before there is a household, Postgres or an image that knows the command.
# compose_bare TAG ARGS...: Compose without the settings that live in Admin, placeholders standing in
# for any still unset. Only for what needs none of them: reading Admin, and starting Postgres.
compose_bare() {
  local tag=$1
  shift
  LAN_IP=${LAN_IP:-127.0.0.1} ADGUARD_MODE=${ADGUARD_MODE:-external} ADGUARD_URL=${ADGUARD_URL:-http://127.0.0.1} \
    ADGUARD_USER=${ADGUARD_USER:-familytime} IMAGE_TAG=$tag docker compose -f deploy/compose.yml "$@"
}

# postgres_up TAG: Postgres alone, started if it is not running, and waited for until healthy. The
# settings live in it (ADR 0035), so at a cold boot it must come first, and it needs none of them:
# its service uses no setting Admin holds, so this never recreates its container (15 December).
postgres_up() {
  [ -n "$(compose_bare "$1" ps --status running -q postgres 2>/dev/null)" ] && return 0
  compose_bare "$1" up -d --wait postgres
}

admin_settings_read() {
  local tag=$1 out line err
  FT_ADMIN_ENV="" FT_ADMIN_PROBLEM="" FT_ADMIN_READ=1
  export FT_ADMIN_ENV FT_ADMIN_PROBLEM FT_ADMIN_READ
  [ -n "$tag" ] && [ "$tag" != none ] || { FT_ADMIN_PROBLEM="nothing is deployed yet"; return 0; }
  # Not through compose(): with the settings files gone, compose.yml's required variables are only
  # known from Admin, which is what this reads. Placeholders stand in for any still unset. This only
  # starts the CLI to read the database: it publishes no port and never reaches AdGuard.
  rd() { compose_bare "$tag" "$@"; }
  # Why it could not be read is kept, so whatever then needs Admin can say so, not just that it is
  # missing. Only plain characters, and not many.
  # `|| true`: on empty input grep finds nothing and fails, which a caller's set -e would turn into a silent stop.
  plain() { printf '%s' "$1" | tr -cd '[:print:]\n' | { grep -v '^ *$' || true; } | tail -n 3 | tr '\n' ' ' | cut -c1-300; }
  err=$(mktemp)
  out=$(rd ps --status running -q postgres 2>"$err") || true
  if [ -z "$out" ]; then
    # What Compose said, when it said anything; the callers already say "Admin could not be read".
    local why
    why=$(plain "$(cat "$err")")
    FT_ADMIN_PROBLEM="Postgres is not running${why:+ ($why)}"
    rm -f "$err"
    return 0
  fi
  if ! out=$(rd run --rm --no-deps -T api node apps/api/dist/cli.js deploy-settings < /dev/null 2>"$err"); then
    FT_ADMIN_PROBLEM="reading Admin through family-time:$tag failed: $(plain "$(cat "$err")")"
    rm -f "$err"
    return 0
  fi
  rm -f "$err"
  [ -n "$out" ] || FT_ADMIN_PROBLEM="Admin answered, but has nothing set yet"
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    if [[ "$line" =~ $ADMIN_LINE ]]; then
      FT_ADMIN_ENV+="$line"$'\n'
    else
      # Only the name, never the value, in case it is not what it should be.
      echo "Admin setting ${line%%=*} is not in the expected form, so it was not used" >&2
    fi
  done <<< "$out"
}

# admin_has NAME: whether Admin set it.
admin_has() { [[ $'\n'"${FT_ADMIN_ENV:-}" == *$'\n'"$1="* ]]; }

# admin_overlay NAME...: each one Admin set replaces the value from the files.
admin_overlay() {
  local name line
  for name in "$@"; do
    while IFS= read -r line; do
      [ "${line%%=*}" = "$name" ] && printf -v "$name" '%s' "${line#*=}" && export "${name?}"
    done <<< "${FT_ADMIN_ENV:-}"
  done
  return 0
}

# admin_profiles: the optional services Admin switched on or off (the Besu ledger, local AI), in
# COMPOSE_PROFILES. Only the profiles Admin set are changed; any other the files name stays.
admin_profiles() {
  local p=",${COMPOSE_PROFILES:-}," pair var profile line on
  for pair in FT_PROFILE_BESU:ledger-besu FT_PROFILE_AI:ai-local; do
    var=${pair%%:*} profile=${pair#*:}
    admin_has "$var" || continue
    on=""
    while IFS= read -r line; do [ "${line%%=*}" = "$var" ] && on=${line#*=}; done <<< "${FT_ADMIN_ENV:-}"
    p=${p//,$profile,/,}
    [ "$on" = 1 ] && p="$p$profile,"
  done
  p=${p#,}
  p=${p%,}
  COMPOSE_PROFILES=$p
  export COMPOSE_PROFILES
}

# admin_import_files TAG: after a good deploy, the old settings files in deploy/.state move into
# Admin through TAG's image (ADR 0035), where Admin does not already have them. A file is removed
# only once every line in it is in Admin; one that could not move stays, and the log says which.
# init.sh still writes them for a brand new server's first deploy, which has no database to ask.
admin_import_files() {
  local tag=$1 f files=() lines="" out now_set line name ok missing
  for f in network adguard ledger practice backup; do
    [ -s "deploy/.state/$f.env" ] && files+=("$f")
  done
  [ "${#files[@]}" -gt 0 ] || return 0
  for f in "${files[@]}"; do lines+="$(grep -Ev '^(#|$)' "deploy/.state/$f.env")"$'\n'; done
  if ! out=$(printf '%s' "$lines" | IMAGE_TAG=$tag compose run --rm --no-deps -T api node apps/api/dist/cli.js admin-import 2>&1); then
    log "could not move the settings files into Admin, so they stay for now: ${out:0:300}"
    return 0
  fi
  log "$out"
  now_set=$(IMAGE_TAG=$tag compose run --rm --no-deps -T api node apps/api/dist/cli.js deploy-settings < /dev/null 2>/dev/null) || return 0
  for f in "${files[@]}"; do
    ok=1 missing=""
    while IFS= read -r line || [ -n "$line" ]; do
      name=${line%%=*}
      [ -n "$name" ] && [[ "$name" != \#* ]] || continue
      # The profiles stand for Besu and local AI, which Admin holds as their own switches.
      [ "$name" = COMPOSE_PROFILES ] && name=FT_PROFILE_AI
      if [[ $'\n'"$now_set" != *$'\n'"$name="* ]]; then ok=0; missing=$name; break; fi
    done < "deploy/.state/$f.env"
    if [ "$ok" = 1 ]; then
      rm -f "deploy/.state/$f.env"
      log "deploy/.state/$f.env is now in Admin, so it was removed"
    else
      log "kept deploy/.state/$f.env: $missing could not be moved into Admin. Set it there, and the file goes at the next update"
    fi
  done
}

# effective_profiles: the profiles in force, those in deploy/.state/ledger.env with Admin's laid over.
effective_profiles() {
  (
    COMPOSE_PROFILES=$(sed -n 's/^COMPOSE_PROFILES=//p' deploy/.state/ledger.env 2>/dev/null | tail -n 1)
    admin_profiles
    printf '%s' "$COMPOSE_PROFILES"
  )
}

# adguard_verdict VERSION ALLOW_UNTESTED: "ok", "warn MESSAGE" or "refuse MESSAGE", by the same rules
# as checkVersion in packages/adguard-client/src/version.ts.
adguard_verdict() {
  local version=$1 allow=$2 t_major t_minor t_patch major minor patch shown
  IFS=. read -r t_major t_minor t_patch <<< "$ADGUARD_TESTED"
  if ! [[ "$version" =~ ^v?([0-9]+)\.([0-9]+)\.([0-9]+) ]]; then
    [ "$allow" = 1 ] && { echo "warn AdGuard reported its version as '$version', which Family time cannot read. Going ahead because ADGUARD_ALLOW_UNTESTED=1."; return; }
    echo "refuse AdGuard reported its version as '$version', which Family time cannot read. It is tested with v$ADGUARD_TESTED."
    return
  fi
  major=${BASH_REMATCH[1]} minor=${BASH_REMATCH[2]} patch=${BASH_REMATCH[3]}
  shown="v$major.$minor.$patch"
  if [ "$major" = "$t_major" ] && [ "$minor" = "$t_minor" ] && [ "$patch" -ge "$t_patch" ]; then
    [ "$patch" = "$t_patch" ] && { echo ok; return; }
    echo "warn AdGuard is $shown, newer than the tested v$ADGUARD_TESTED in the same series. That is supported; every change is read back to check it held."
    return
  fi
  if [ "$major" -lt "$t_major" ] || { [ "$major" = "$t_major" ] && [ "$minor" -lt "$t_minor" ]; } || { [ "$major" = "$t_major" ] && [ "$minor" = "$t_minor" ]; }; then
    echo "refuse AdGuard is $shown, older than v$ADGUARD_TESTED, the version Family time is tested with. Update AdGuard Home, then run this again."
    return
  fi
  [ "$allow" = 1 ] && { echo "warn AdGuard is $shown, a newer series than the tested v$ADGUARD_TESTED. Going ahead because ADGUARD_ALLOW_UNTESTED=1: watch Control for devices that show Not confirmed."; return; }
  echo "refuse AdGuard is $shown, a newer series than the tested v$ADGUARD_TESTED, and its API may have changed. Wait for a Family time update, or accept the risk by adding ADGUARD_ALLOW_UNTESTED=1 to deploy/.state/adguard.env."
}

# adguard_check: for an external AdGuard, from this server: can it be reached, does the login work,
# and is its version one Family time supports. Prints "warn ..." lines to pass on, or the problem.
# The password goes to curl on standard input, never on its command line. Load adguard.env first.
adguard_check() {
  local body err code rc=0 pw version verdict cacert=()
  body=$(mktemp) err=$(mktemp)
  pw=$(cat secrets/adguard_password 2>/dev/null)
  [ -n "$pw" ] || { rm -f "$body" "$err"; echo "secrets/adguard_password is empty. Run ./scripts/init.sh --adguard-new-password"; return 1; }
  [ "$ADGUARD_CA" = 1 ] && cacert=(--cacert secrets/adguard_ca.pem)
  esc() { local s=${1//\\/\\\\}; printf '%s' "${s//\"/\\\"}"; }
  # -q first: root's ~/.curlrc is never read. --noproxy: the login never goes through a proxy.
  code=$(printf 'user = "%s:%s"\n' "$(esc "$ADGUARD_USER")" "$(esc "$pw")" \
    | curl -q -sS --noproxy '*' --max-time 10 -K - "${cacert[@]}" -o "$body" -w '%{http_code}' "$ADGUARD_URL/control/status" 2>"$err") || rc=$?
  if [ "$rc" != 0 ]; then
    case $rc in
      35 | 51 | 58 | 60) echo "AdGuard at $ADGUARD_URL has a certificate this server does not trust ($(head -c 200 "$err" | tr -cd '[:print:]')). For a self-signed certificate, put it in secrets/adguard_ca.pem and set ADGUARD_CA=1 in deploy/.state/adguard.env (docs/setup/network.md)." ;;
      *) echo "could not reach AdGuard at $ADGUARD_URL from this server ($(head -c 200 "$err" | tr -cd '[:print:]')). Check the address in deploy/.state/adguard.env, and that AdGuard's web page answers from this server's network." ;;
    esac
    rm -f "$body" "$err"
    return 1
  fi
  case $code in
    200) ;;
    401 | 403) rm -f "$body" "$err"; echo "AdGuard at $ADGUARD_URL refused the login for user $ADGUARD_USER. Check the user in AdGuard and the password: ./scripts/init.sh --adguard-new-password replaces it."; return 1 ;;
    301 | 302 | 303 | 307 | 308) rm -f "$body" "$err"; echo "AdGuard at $ADGUARD_URL is not set up yet, or redirects elsewhere. Finish its own setup in its web page first; Family time never runs it on an AdGuard it does not run itself."; return 1 ;;
    *) rm -f "$body" "$err"; echo "AdGuard at $ADGUARD_URL answered HTTP $code to /control/status. Is ADGUARD_URL the address of AdGuard's web page?"; return 1 ;;
  esac
  version=$(sed -nE 's/.*"version":"([^"]*)".*/\1/p' "$body" | head -n 1)
  # Only the characters a version has, so nothing from the network reaches the terminal as is.
  version=${version//[^0-9A-Za-z.+-]/}
  version=${version:0:40}
  rm -f "$body" "$err"
  verdict=$(adguard_verdict "$version" "$ADGUARD_ALLOW_UNTESTED")
  case $verdict in
    ok) return 0 ;;
    warn\ *) echo "$verdict"; return 0 ;;
    *) echo "${verdict#refuse }"; return 1 ;;
  esac
}

# The production stack. LAN_IP (the kiosk's address, and where the bundled AdGuard publishes port 53)
# comes from network.env; the ledger choice (LEDGER_ADAPTER and COMPOSE_PROFILES) from ledger.env, if
# the owner made one; the AdGuard choice from adguard.env, which adds the adguard-bundled profile.
compose() {
  (
    # Admin is where the settings live (ADR 0035). A script that never read it reads it here, so no
    # script can go without: verify.sh and measure.sh did, once the files had gone (9 December).
    [ -n "${FT_ADMIN_READ:-}" ] || admin_settings_read "${IMAGE_TAG:-$(state_read current)}"
    for env in deploy/.state/network.env deploy/.state/ledger.env; do
      [ -f "$env" ] || continue
    # Only the settings each is for, checked before the shell reads them, so neither can run a
    # command or change IMAGE_TAG or anything else.
    if [ "$env" = deploy/.state/network.env ] && grep -Evq '^(#.*|LAN_IP=[0-9]{1,3}(\.[0-9]{1,3}){3}|KIOSK_HOST_PORT=[0-9]{2,5}|KIOSK_PUBLIC_URL=http://[A-Za-z0-9.-]+(:[0-9]{2,5})?|)$' "$env"; then
      echo "deploy/.state/network.env may only hold LAN_IP=<the address the kiosk is published on>, KIOSK_HOST_PORT=<port> and KIOSK_PUBLIC_URL=http://<the address people open>." >&2
      exit 1
    fi
    if [ "$env" = deploy/.state/ledger.env ] && grep -Evq '^(#.*|LEDGER_ADAPTER=(postgres|besu)|COMPOSE_PROFILES=(ledger-besu|ai-local|ledger-besu,ai-local)|)$' "$env"; then
      echo "deploy/.state/ledger.env may only hold LEDGER_ADAPTER=postgres|besu and COMPOSE_PROFILES=ledger-besu, ai-local or ledger-besu,ai-local (docs/setup/besu.md, docs/setup/ai-and-mcp.md)." >&2
      exit 1
    fi
      set -a
      # shellcheck source=/dev/null
      . "$env"
      set +a
    done
    # What the owner set in Admin wins over the files (ADR 0035).
    admin_overlay LAN_IP KIOSK_HOST_PORT LEDGER_ADAPTER KIOSK_PUBLIC_URL
    admin_profiles
    local rc=0
    load_adguard_env || rc=$?
    [ "$rc" = 1 ] && { echo "Family time doesn't know which AdGuard Home to use yet: set it in Admin, under Blocking, or run ./scripts/init.sh (docs/setup/network.md).${FT_ADMIN_PROBLEM:+ Admin could not be read: $FT_ADMIN_PROBLEM}" >&2; exit 1; }
    [ "$rc" = 0 ] || exit 1
    export ADGUARD_MODE ADGUARD_URL ADGUARD_USER ADGUARD_ALLOW_UNTESTED ADGUARD_CA_FILE
    if [ "$ADGUARD_MODE" = bundled ]; then
      export COMPOSE_PROFILES="${COMPOSE_PROFILES:+$COMPOSE_PROFILES,}adguard-bundled"
    fi
    docker compose -f deploy/compose.yml "$@"
  )
}

compose_test() {
  docker compose -f deploy/compose.test.yml "$@"
}

# What startup_check runs inside the container, as root, with compose.yml's own settings: the
# image's real entrypoint, then checks that node reads every secret and nobody can write there.
STARTUP_CHECK_SCRIPT=$(cat <<'CHECK'
set -eu
want=$(ls /run/secrets | wc -l)
[ "$want" -gt 0 ] || { echo "start-up check: no secrets were mounted" >&2; exit 1; }
WANT=$want /usr/local/bin/docker-entrypoint.sh sh -c '
  set -eu
  [ "$(id -un)" = node ] || { echo "start-up check: the app runs as $(id -un), not node" >&2; exit 1; }
  n=0
  for f in /run/app-secrets/*; do cat "$f" > /dev/null; n=$((n + 1)); done
  [ "$n" = "$WANT" ] || { echo "start-up check: node reads $n of $WANT secrets" >&2; exit 1; }
  if touch /run/app-secrets/.probe 2>/dev/null; then echo "start-up check: node can write to /run/app-secrets" >&2; exit 1; fi
  echo "start-up check: node reads all $n secrets and cannot write to /run/app-secrets"
'
if touch /run/app-secrets/.probe 2>/dev/null; then echo "start-up check: root can still write to /run/app-secrets" >&2; exit 1; fi
echo "start-up check: root cannot write to /run/app-secrets either"
CHECK
)

# startup_check TAG (ADR 0030): runs TAG's entrypoint the way the stack will, before anything live
# changes. Through `compose run` on the worker (the service with the most secrets), so its
# capabilities, read-only root, tmpfs and no-new-privileges come from compose.yml itself, never a
# copy that could drift. Only the secrets' files are swapped, for dummies, by a one-file override.
# No dependencies start; the container is removed afterwards.
startup_check() {
  local tag=$1 dir rc=0 s
  dir=$(mktemp -d)
  printf 'secrets:\n' > "$dir/override.yml"
  for s in postgres_password adguard_password adguard_ca.pem vapid_private.pem vapid_public.txt ledger_signer_key besu_node_key master_key oidc_client_secret; do
    (umask 077 && printf 'dummy %s\n' "$s" > "$dir/$s")
    printf '  %s:\n    file: %s\n' "$s" "$dir/$s" >> "$dir/override.yml"
  done
  IMAGE_TAG=$tag run_logged compose -f "$dir/override.yml" run --rm --no-deps -T --entrypoint sh worker -c "$STARTUP_CHECK_SCRIPT" || rc=$?
  rm -rf "$dir"
  return "$rc"
}

# needs_root NAME: stops, saying to use sudo, when deploy/.state is there but this user cannot read
# it. Without this, a root-only state folder read as "nothing is deployed yet" (10 December).
needs_root() {
  if [ -d deploy/.state ] && { [ ! -r deploy/.state ] || [ ! -x deploy/.state ]; }; then
    echo "$1: deploy/.state can only be read by root on this server. Run it with sudo: sudo ./scripts/$1" >&2
    exit 2
  fi
}

state_read() {
  local file="deploy/.state/$1"
  [ -s "$file" ] && cat "$file" || true
}

state_write() {
  mkdir -p deploy/.state
  printf '%s\n' "$2" > "deploy/.state/$1.tmp"
  mv "deploy/.state/$1.tmp" "deploy/.state/$1"
}
