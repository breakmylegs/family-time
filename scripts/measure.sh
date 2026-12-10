#!/usr/bin/env bash
# What Family time costs this server (ADR 0028): memory and CPU for each container and the host,
# the Besu chain's size, height and block rate, Postgres's size, Docker's disk use, and how the
# chain and the database grow per day. Prints everything in full; nothing is trimmed.
#
#   ./scripts/measure.sh                 one report, CPU averaged over 60 seconds
#   ./scripts/measure.sh --sample 120    the same, averaged over 120 seconds
#   ./scripts/measure.sh --watch 3600    the peak while something else runs (for example
#                                        ./scripts/update.sh in another terminal): samples every
#                                        5 seconds for up to an hour, Ctrl-C ends it early
#   ./scripts/measure.sh --baseline 600 --label idle
#                                        ten minutes of normal life (ADR 0032): memory, RSS and
#                                        page cache, CPU average and peak and disk writes for each
#                                        container and each process in it, the busiest processes
#                                        outside them, health checks, Postgres's writes per minute,
#                                        pg-boss jobs by queue, and AdGuard's cache and filter
#                                        lists. Saved as a table in .deploy/measure/
#
# Each report adds a line to .deploy/measure/history.tsv, so the next one can say how much the
# chain and the database grew per day since the first. Only reads: it changes nothing in the stack.
set -uo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root" || exit 1
# shellcheck source=lib/deploy-lib.sh
source scripts/lib/deploy-lib.sh

sample=60
watch=0
baseline_s=0
label=now
while [ $# -gt 0 ]; do
  case $1 in
    --sample) sample=${2:-}; shift 2 ;;
    --watch) watch=${2:-}; shift 2 ;;
    --baseline) baseline_s=${2:-}; shift 2 ;;
    --label) label=${2:-}; shift 2 ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    *) echo "measure.sh: unknown option $1 (try -h)" >&2; exit 2 ;;
  esac
done
[[ "$sample" =~ ^[0-9]+$ ]] && [[ "$watch" =~ ^[0-9]+$ ]] && [[ "$baseline_s" =~ ^[0-9]+$ ]] || { echo "measure.sh: --sample, --watch and --baseline take a number of seconds" >&2; exit 2; }
[[ "$label" =~ ^[a-z0-9-]{1,32}$ ]] || { echo "measure.sh: --label is a short name in lower case, such as idle or burst" >&2; exit 2; }

export IMAGE_TAG
needs_root measure.sh
IMAGE_TAG=$(state_read current)
IMAGE_TAG=${IMAGE_TAG:-none}
# The settings live in Admin now (ADR 0035): read once, for every compose call below.
admin_settings_read "$IMAGE_TAG"

section() { printf '\n===== %s\n' "$*"; }

if [ "$baseline_s" -gt 0 ]; then
  # shellcheck source=lib/baseline.sh
  source scripts/lib/baseline.sh
  baseline "$baseline_s" "$label"
  exit $?
fi

# MiB from a docker size like 512MiB, 1.5GiB, 300kB or 0B.
to_mib() {
  awk -v s="$1" 'BEGIN {
    n = s; sub(/[A-Za-z]+$/, "", n); u = s; sub(/^[0-9.]+/, "", u)
    f = 1 / 1048576
    if (u == "KiB") f = 1 / 1024; else if (u == "kB") f = 1000 / 1048576
    else if (u == "MiB") f = 1; else if (u == "MB") f = 1000000 / 1048576
    else if (u == "GiB") f = 1024; else if (u == "GB") f = 1000000000 / 1048576
    printf "%.1f", n * f
  }'
}

meminfo() { awk -v k="$1" '$1 == k":" { print int($2 / 1024) }' /proc/meminfo 2>/dev/null; }
host_used_mib() {
  local total avail
  total=$(meminfo MemTotal) avail=$(meminfo MemAvailable)
  [ -n "$total" ] && [ -n "$avail" ] && echo $((total - avail))
}

# Busy and steal jiffies, summed over every CPU, from /proc/stat.
cpu_jiffies() { awk '$1 == "cpu" { steal = ($9 == "" ? 0 : $9); busy = $2 + $3 + $4 + $7 + $8; print busy, steal, busy + $5 + $6 + steal }' /proc/stat 2>/dev/null; }

# One line per running container: name, memory MiB, CPU %.
stats_once() {
  docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}' 2>/dev/null \
    | while read -r name used _ _ cpu; do printf '%s %s %s\n' "$name" "$(to_mib "$used")" "${cpu%\%}"; done
}

if [ "$watch" -gt 0 ]; then
  section "peak memory, sampled every 5 seconds for up to $watch seconds (Ctrl-C ends it early)"
  declare -A peak=()
  host_peak=0
  stop=0
  trap 'stop=1' INT
  end=$((SECONDS + watch))
  while [ "$stop" = 0 ] && [ "$SECONDS" -lt "$end" ]; do
    total=0
    line=""
    while read -r name mib _; do
      [ -n "$name" ] || continue
      total=$(awk -v a="$total" -v b="$mib" 'BEGIN { printf "%.1f", a + b }')
      line="$line $name=${mib}MiB"
      if awk -v a="$mib" -v b="${peak[$name]:-0}" 'BEGIN { exit !(a > b) }'; then peak[$name]=$mib; fi
    done < <(stats_once)
    used=$(host_used_mib)
    [ -n "$used" ] && [ "$used" -gt "$host_peak" ] && host_peak=$used
    printf '%s host used %s MiB, containers %s MiB:%s\n' "$(date -u +%H:%M:%S)" "${used:-?}" "$total" "$line"
    sleep 5 &
    wait $! 2>/dev/null
  done
  trap - INT
  section "peaks"
  printf 'host used memory peak: %s MiB of %s MiB\n' "$host_peak" "$(meminfo MemTotal)"
  for name in "${!peak[@]}"; do printf '%s peak %s MiB\n' "$name" "${peak[$name]}"; done | sort
  exit 0
fi

section "when and what"
echo "date: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "deployed: $IMAGE_TAG; checked out: $(git rev-parse --short=12 HEAD 2>/dev/null || echo unknown)"

section "host"
echo "kernel: $(uname -sr)"
echo "CPUs: $(nproc 2>/dev/null || echo unknown)"
swap_total=$(meminfo SwapTotal) swap_free=$(meminfo SwapFree)
echo "memory: total $(meminfo MemTotal) MiB, available $(meminfo MemAvailable) MiB, swap used $(( ${swap_total:-0} - ${swap_free:-0} )) MiB"
echo "load (1, 5, 15 min): $(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null || echo unknown)"
echo "docker: $(docker version --format '{{.Server.Version}}' 2>/dev/null || echo unknown); compose: $(docker compose version --short 2>/dev/null || echo unknown)"

section "containers: limits"
docker ps -q --filter label=com.docker.compose.project=family-time 2>/dev/null \
  | while read -r id; do
      docker inspect -f '{{.Name}} memory limit {{.HostConfig.Memory}} bytes, cpus {{.HostConfig.NanoCpus}} (billionths)' "$id" 2>/dev/null
    done | sed 's#^/##'

besu_running=$(compose ps --status running -q besu 2>/dev/null)
rpc() {
  compose exec -T worker node -e "fetch('http://besu:8545',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'eth_blockNumber',params:[]})}).then(r=>r.json()).then(j=>console.log(parseInt(j.result,16)),()=>console.log('none'))" 2>/dev/null
}
block_start=""
[ -n "$besu_running" ] && block_start=$(rpc)

section "containers: memory now, and CPU averaged over $sample seconds"
before=$(cpu_jiffies)
if [ "$sample" -gt 0 ]; then
  # docker stats keeps printing; each block is one reading of every container.
  timeout "$sample" docker stats --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}' 2>/dev/null \
    | sed 's/\x1b\[[0-9;]*[A-Za-z]//g' \
    | awk 'NF >= 5 { name = $1; cpu = $5; sub(/%/, "", cpu); sum[name] += cpu; n[name]++; mem[name] = $2 }
           END { for (k in sum) printf "%s mem %s cpu-avg %.2f%% (%d readings)\n", k, mem[k], sum[k] / n[k], n[k] }' \
    | sort
else
  stats_once | while read -r name mib cpu; do printf '%s mem %sMiB cpu %s%%\n' "$name" "$mib" "$cpu"; done
fi
after=$(cpu_jiffies)
if [ -n "$before" ] && [ -n "$after" ]; then
  read -r b0 s0 t0 <<< "$before"
  read -r b1 s1 t1 <<< "$after"
  awk -v b=$((b1 - b0)) -v s=$((s1 - s0)) -v t=$((t1 - t0)) -v c="$(nproc 2>/dev/null || echo 1)" 'BEGIN {
    if (t > 0) printf "host CPU busy %.1f%% of all %d CPUs (%.2f CPUs), steal %.1f%%\n", 100 * b / t, c, c * b / t, 100 * s / t
  }'
fi
echo "host memory used now: $(host_used_mib) MiB"

section "Besu ledger"
chain_bytes=""
block_end=""
if [ -z "$besu_running" ]; then
  echo "not running (the ledger-besu profile is off, or the node is stopped)"
else
  block_end=$(rpc)
  echo "block now: ${block_end:-unknown}"
  if [[ "$block_start" =~ ^[0-9]+$ ]] && [[ "$block_end" =~ ^[0-9]+$ ]] && [ "$sample" -gt 0 ]; then
    echo "blocks made during the $sample second sample: $((block_end - block_start))"
  fi
  echo "genesis qbft settings: $(compose exec -T besu sh -c "grep -o '\"qbft\": {[^}]*}' /opt/besu/data/genesis.json" 2>/dev/null || echo unknown)"
  echo "genesis changed by ADR 0028: $(compose exec -T besu sh -c 'test -e /opt/besu/data/genesis.json.before-adr-0028 && echo yes || echo no' 2>/dev/null || echo unknown)"
  chain_bytes=$(compose exec -T besu du -sb /opt/besu/data/chain 2>/dev/null | awk '{ print $1 }')
  echo "chain folder: ${chain_bytes:-unknown} bytes"
fi

section "Postgres"
pg_bytes=""
if [ -n "$(compose ps --status running -q postgres 2>/dev/null)" ]; then
  psql() { compose exec -T postgres psql -U family_time -d family_time -At -F ' ' -c "$1" 2>/dev/null; }
  pg_bytes=$(psql "select pg_database_size('family_time')")
  echo "database: ${pg_bytes:-unknown} bytes"
  echo "connections now: $(psql "select count(*) from pg_stat_activity where datname = 'family_time'")"
  echo "settings: $(psql "select string_agg(name || '=' || setting || coalesce(unit, ''), ', ' order by name) from pg_settings where name in ('max_connections','shared_buffers','work_mem','jit','autovacuum_naptime')")"
  echo "largest tables (bytes, with indexes):"
  psql "select relname, pg_total_relation_size(c.oid) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'r' and n.nspname not in ('pg_catalog','information_schema') order by 2 desc limit 15" | sed 's/^/  /'
  echo "ledger contracts ever deployed (address, deployed block, active):"
  contracts=$(psql "select address, deployed_block, active from ledger_contracts order by deployed_block")
  if [ -n "$contracts" ]; then printf '%s\n' "$contracts" | sed 's/^/  /'; else echo "  none"; fi
  echo "ledger transactions by status: $(psql "select coalesce(string_agg(status || ' ' || n, ', '), 'none') from (select status, count(*) n from ledger_tx group by status order by status) s")"
else
  echo "not running"
fi

section "Docker disk use"
docker system df 2>/dev/null || echo unknown

section "growth per day"
mkdir -p .deploy/measure
history=.deploy/measure/history.tsv
now=$(date -u +%s)
[ -s "$history" ] || printf 'epoch\tchain_bytes\tblock\tpg_bytes\n' > "$history"
first=$(awk -F'\t' -v now="$now" 'NR > 1 && now - $1 >= 3600 { print; exit }' "$history")
if [ -n "$first" ]; then
  IFS=$'\t' read -r e0 c0 k0 p0 <<< "$first"
  days=$(awk -v s=$((now - e0)) 'BEGIN { printf "%.3f", s / 86400 }')
  echo "since $(date -u -d "@$e0" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo "$e0") ($days days):"
  per_day() { awk -v a="$1" -v b="$2" -v d="$days" 'BEGIN { if (a != "" && b != "" && d > 0) printf "%.0f", (b - a) / d; else printf "unknown" }'; }
  echo "  chain: $(per_day "$c0" "$chain_bytes") bytes a day, $(per_day "$k0" "$block_end") blocks a day"
  echo "  database: $(per_day "$p0" "$pg_bytes") bytes a day"
else
  echo "the first report an hour or more old is the baseline; run this again later to see growth"
fi
printf '%s\t%s\t%s\t%s\n' "$now" "$chain_bytes" "$block_end" "$pg_bytes" >> "$history"
echo "history: $history"
