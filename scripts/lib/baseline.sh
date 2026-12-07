# The baseline for measure.sh (ADR 0032): what each container, each process in it and the host
# use over a stretch of normal life, read from the kernel's own counters (cgroup v2 and /proc) every
# few seconds. Reading those files costs next to nothing, so the measuring hardly shows in what it
# measures, unlike `docker stats`, which makes dockerd do the work.
#
# Sourced by measure.sh, which has already loaded deploy-lib.sh. Only reads: it changes nothing.
#
#   FT_CGROUP_ROOT  the cgroup v2 mount (/sys/fs/cgroup)
#   FT_PROC_ROOT    procfs (/proc)
#   FT_BASELINE_STEP  seconds between samples (5)

CG=${FT_CGROUP_ROOT:-/sys/fs/cgroup}
PROC=${FT_PROC_ROOT:-/proc}
STEP=${FT_BASELINE_STEP:-5}
TICKS=$(getconf CLK_TCK 2>/dev/null || echo 100)

# Microseconds since the epoch, without starting a process.
now_us() { local t=${EPOCHREALTIME/./}; NOW_US=${t/,/}; }

# The groups to follow: each container, then the Docker daemons. Sets G_NAME[], G_PATH[].
find_groups() {
  G_NAME=() G_PATH=()
  local name id pid line path
  while read -r name id; do
    [ -n "$id" ] || continue
    pid=$(docker inspect -f '{{.State.Pid}}' "$id" 2>/dev/null)
    path=""
    if [ -n "$pid" ] && [ -r "$PROC/$pid/cgroup" ]; then
      while IFS= read -r line; do [[ "$line" == 0::* ]] && path=${line#0::}; done < "$PROC/$pid/cgroup"
    fi
    if [ -n "$path" ] && [ -r "$CG$path/cpu.stat" ]; then
      G_NAME+=("$name") G_PATH+=("$CG$path")
    else
      echo "no cgroup v2 counters for $name (pid ${pid:-unknown}); left out"
    fi
  done < <(docker ps --filter label=com.docker.compose.project=family-time --format '{{.Names}} {{.ID}}' 2>/dev/null | sort)
  for path in system.slice/docker.service system.slice/containerd.service; do
    [ -r "$CG/$path/cpu.stat" ] && G_NAME+=("${path#system.slice/}") G_PATH+=("$CG/$path")
  done
}

# Reads one group's counters into R_CPU (microseconds), R_MEM (bytes) and R_WR (bytes written).
read_group() {
  local k v rest
  R_CPU=0 R_MEM=0 R_WR=0
  while read -r k v; do [ "$k" = usage_usec ] && R_CPU=$v; done < "$1/cpu.stat"
  [ -r "$1/memory.current" ] && read -r R_MEM < "$1/memory.current"
  if [ -r "$1/io.stat" ]; then
    while read -r _ rest; do
      for kv in $rest; do [[ "$kv" == wbytes=* ]] && R_WR=$((R_WR + ${kv#wbytes=})); done
    done < "$1/io.stat"
  fi
}

# Host: H_BUSY and H_TOTAL jiffies, H_USED MiB (total less available), H_WR bytes written to disks.
read_host() {
  local cpu u n s i w q sq st k v
  read -r cpu u n s i w q sq st _ < "$PROC/stat"
  H_BUSY=$((u + n + s + q + sq)) H_TOTAL=$((u + n + s + i + w + q + sq + ${st:-0}))
  local total=0 avail=0
  while read -r k v _; do
    case $k in MemTotal:) total=$v ;; MemAvailable:) avail=$v ;; esac
  done < "$PROC/meminfo"
  H_USED=$(((total - avail) / 1024)) H_TOTAL_MIB=$((total / 1024))
  H_WR=0
  local maj min dev f1 f2 f3 f4 f5 f6 sectors
  if [ -r "$PROC/diskstats" ]; then
    while read -r maj min dev f1 f2 f3 f4 f5 f6 sectors _; do
      # Whole disks only, so a partition is not counted twice.
      [[ "$dev" =~ ^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme[0-9]+n[0-9]+|mmcblk[0-9]+)$ ]] && H_WR=$((H_WR + sectors * 512))
    done < "$PROC/diskstats"
  fi
}

# Every process: "pid cpu-ticks rss-kib cgroup comm", one line each.
processes() {
  local d pid stat rest comm rss k v cg line
  for d in "$PROC"/[0-9]*; do
    pid=${d##*/}
    [ -r "$d/stat" ] || continue
    IFS= read -r stat < "$d/stat" 2>/dev/null || continue
    comm=${stat#*(}; comm=${comm%)*}; comm=${comm// /_}
    rest=${stat##*) }
    # shellcheck disable=SC2086
    set -- $rest
    rss=0
    while read -r k v _; do [ "$k" = VmRSS: ] && rss=$v; done < "$d/status" 2>/dev/null
    cg=""
    while IFS= read -r line; do [[ "$line" == 0::* ]] && cg=${line#0::}; done < "$d/cgroup" 2>/dev/null
    printf '%s %s %s %s %s\n' "$pid" "$((${12} + ${13}))" "$rss" "${cg:-/}" "$comm"
  done
}

pg() { compose exec -T postgres psql -U family_time -d family_time -At -F ' ' -c "$1" 2>/dev/null; }
# Postgres's own counters: transactions, WAL position, and rows written per table.
pg_counters() {
  pg "select 'xact', xact_commit + xact_rollback from pg_stat_database where datname = 'family_time'
      union all select 'wal', pg_wal_lsn_diff(pg_current_wal_lsn(), '0/0')::bigint
      union all select schemaname || '.' || relname, n_tup_ins + n_tup_upd + n_tup_del from pg_stat_user_tables"
}

mib() { awk -v b="$1" 'BEGIN { printf "%.1f", b / 1048576 }'; }

baseline() {
  local seconds=$1 label=$2
  [ -r "$PROC/stat" ] || { echo "measure.sh: $PROC/stat is not readable, so there is nothing to measure" >&2; return 3; }
  [ -r "$CG/cgroup.controllers" ] || { echo "measure.sh: no cgroup v2 at $CG, so containers cannot be measured one by one" >&2; return 3; }
  local stamp out
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  mkdir -p .deploy/measure
  out=.deploy/measure/baseline-$label-$stamp.md
  {
    section "baseline: $label, $seconds seconds, a sample every $STEP seconds"
    echo "date: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "deployed: $IMAGE_TAG; checked out: $(git rev-parse --short=12 HEAD 2>/dev/null || echo unknown)"
    echo "CPUs: $(nproc 2>/dev/null || echo unknown); kernel: $(uname -sr)"
    find_groups
    if [ "${#G_NAME[@]}" = 0 ]; then echo "measure.sh: no containers or groups to measure" >&2; exit 3; fi

    local i n=${#G_NAME[@]}
    local -a cpu0 cpu_last mem_max mem_last wr0 cpu_peak
    local -A proc0=()
    # Each set of readings is timed from the moment it was taken: the process list and Postgres take
    # a while, and that time must not count as the containers' own.
    local pid ticks rss cg comm
    # Processes are timed from the middle of each listing, which takes a moment of its own.
    now_us
    local tp0=$NOW_US
    while read -r pid ticks rss cg comm; do proc0[$pid]=$ticks; done < <(processes)
    now_us
    tp0=$(((tp0 + NOW_US) / 2))
    local pgc0
    pgc0=$(pg_counters)
    now_us
    local t0=$NOW_US
    for ((i = 0; i < n; i++)); do
      read_group "${G_PATH[$i]}"
      cpu0[i]=$R_CPU cpu_last[i]=$R_CPU mem_max[i]=$R_MEM mem_last[i]=$R_MEM wr0[i]=$R_WR cpu_peak[i]=0
    done
    read_host
    local hb0=$H_BUSY ht0=$H_TOTAL hb_last=$H_BUSY ht_last=$H_TOTAL hused_max=$H_USED hwr0=$H_WR host_peak=0
    local t_last=$t0 end=$((SECONDS + seconds)) samples=0

    while [ "$SECONDS" -lt "$end" ]; do
      sleep "$STEP"
      now_us
      local dt=$((NOW_US - t_last))
      [ "$dt" -gt 0 ] || dt=1
      for ((i = 0; i < n; i++)); do
        read_group "${G_PATH[$i]}"
        local pct=$(((R_CPU - cpu_last[i]) * 10000 / dt))
        [ "$pct" -gt "${cpu_peak[$i]}" ] && cpu_peak[i]=$pct
        cpu_last[i]=$R_CPU mem_last[i]=$R_MEM
        [ "$R_MEM" -gt "${mem_max[$i]}" ] && mem_max[i]=$R_MEM
      done
      read_host
      local db=$((H_BUSY - hb_last)) dtot=$((H_TOTAL - ht_last))
      # Host busy as a share of one core, like the containers' figures.
      [ "$dtot" -gt 0 ] && { local hp=$((db * 10000 * $(nproc 2>/dev/null || echo 1) / dtot)); [ "$hp" -gt "$host_peak" ] && host_peak=$hp; }
      hb_last=$H_BUSY ht_last=$H_TOTAL t_last=$NOW_US
      [ "$H_USED" -gt "$hused_max" ] && hused_max=$H_USED
      samples=$((samples + 1))
    done
    local span=$((t_last - t0))
    [ "$span" -gt 0 ] || span=1
    local hostavg=0
    [ $((ht_last - ht0)) -gt 0 ] && hostavg=$(((hb_last - hb0) * 10000 * $(nproc 2>/dev/null || echo 1) / (ht_last - ht0)))
    two(){ printf '%d.%02d' $(($1 / 100)) $(($1 % 100)); }

    section "per container (CPU in % of one core; memory as the kernel counts it for the container)"
    echo "| container | memory now MiB | memory peak MiB | anon (RSS) MiB | file cache MiB | lifetime peak MiB | CPU avg % | CPU peak % | disk writes MiB |"
    echo "|---|---|---|---|---|---|---|---|---|"
    local sum_mem=0 sum_avg=0
    for ((i = 0; i < n; i++)); do
      local anon=0 file=0 k v lifetime=""
      if [ -r "${G_PATH[$i]}/memory.stat" ]; then
        while read -r k v; do case $k in anon) anon=$v ;; file) file=$v ;; esac; done < "${G_PATH[$i]}/memory.stat"
      fi
      [ -r "${G_PATH[$i]}/memory.peak" ] && read -r lifetime < "${G_PATH[$i]}/memory.peak"
      read_group "${G_PATH[$i]}"
      local avg=$(((cpu_last[i] - cpu0[i]) * 10000 / span))
      printf '| %s | %s | %s | %s | %s | %s | %s | %s | %s |\n' "${G_NAME[$i]}" "$(mib "${mem_last[$i]}")" "$(mib "${mem_max[$i]}")" "$(mib "$anon")" "$(mib "$file")" \
        "$([ -n "$lifetime" ] && mib "$lifetime" || echo unknown)" "$(two "$avg")" "$(two "${cpu_peak[$i]}")" "$(mib $((R_WR - wr0[i])))"
      case ${G_NAME[$i]} in docker.service | containerd.service) ;; *) sum_mem=$((sum_mem + mem_last[i])) sum_avg=$((sum_avg + avg)) ;; esac
    done
    printf '| **all containers** | %s | | | | | %s | | |\n' "$(mib "$sum_mem")" "$(two "$sum_avg")"
    read_host
    printf '| **host** (used = total less available) | %s | %s | | | | %s | %s | %s |\n' "$H_USED" "$hused_max" "$(two "$hostavg")" "$(two "$host_peak")" "$(mib $((H_WR - hwr0)))"
    echo "host memory: $H_TOTAL_MIB MiB in all; samples: $samples"
    awk '$1 == "SwapTotal:" { t = $2 } $1 == "SwapFree:" { f = $2 } $1 == "Cached:" { c = $2 } END { printf "page cache %d MiB, swap used %d MiB\n", c / 1024, (t - f) / 1024 }' "$PROC/meminfo"

    section "per process, inside each container and Docker's own services (CPU in % of one core over the whole baseline)"
    local -A gname=()
    for ((i = 0; i < n; i++)); do gname[${G_PATH[$i]#"$CG"}]=${G_NAME[$i]}; done
    local -a rows=()
    local plist
    now_us
    local tp1=$NOW_US
    plist=$(processes)
    now_us
    local pspan=$(((tp1 + NOW_US) / 2 - tp0))
    [ "$pspan" -gt 0 ] || pspan=1
    while read -r pid ticks rss cg comm; do
      local was=${proc0[$pid]:-}
      local used=$((ticks - ${was:-$ticks}))
      local owner=${gname[$cg]:-}
      # In hundredths of a percent, like the rest.
      local pct=$((used * 10000000000 / TICKS / pspan))
      rows+=("$pct|$pid|$rss|${owner:-host:$cg}|$comm|${was:+old}")
    done <<< "$plist"
    echo "| where | process | pid | RSS MiB | CPU % |"
    echo "|---|---|---|---|---|"
    printf '%s\n' "${rows[@]}" | awk -F'|' '$4 !~ /^host:/' | sort -t'|' -k4,4 -k1,1nr \
      | awk -F'|' '{ printf "| %s | %s | %s | %.1f | %d.%02d%s |\n", $4, $5, $2, $3 / 1024, $1 / 100, $1 % 100, ($6 == "" ? " (started during)" : "") }'

    section "the busiest processes outside the containers"
    echo "| cgroup | process | pid | RSS MiB | CPU % |"
    echo "|---|---|---|---|---|"
    printf '%s\n' "${rows[@]}" | awk -F'|' '$4 ~ /^host:/' | sort -t'|' -k1,1nr | head -n 15 \
      | awk -F'|' '{ sub(/^host:/, "", $4); printf "| %s | %s | %s | %.1f | %d.%02d |\n", $4, $5, $2, $3 / 1024, $1 / 100, $1 % 100 }'

    section "timers and polling"
    echo "health checks (interval in nanoseconds, then the command):"
    docker ps -q --filter label=com.docker.compose.project=family-time 2>/dev/null | while read -r id; do
      docker inspect -f '{{.Name}} {{if .Config.Healthcheck}}{{.Config.Healthcheck.Interval}} {{json .Config.Healthcheck.Test}}{{else}}none{{end}}' "$id" 2>/dev/null
    done | sed 's#^/#  #' | sort
    local pgc1
    pgc1=$(pg_counters)
    if [ -n "$pgc0" ] && [ -n "$pgc1" ]; then
      echo "Postgres, per minute over the baseline:"
      awk -v span="$span" 'NR == FNR { a[$1] = $2; next } { d = $2 - a[$1]; m = d * 60000000 / span
          if ($1 == "xact") printf "  transactions: %.1f\n", m
          else if ($1 == "wal") printf "  WAL written: %.1f KiB\n", m / 1024
          else if (d > 0) printf "  rows written to %s: %.1f\n", $1, m }' <(printf '%s\n' "$pgc0") <(printf '%s\n' "$pgc1")
      echo "pg-boss jobs made during the baseline, by queue:"
      local jobs
      jobs=$(pg "select name, count(*) from pgboss.job where created_on > now() - make_interval(secs => $((span / 1000000))) group by name order by 2 desc")
      if [ -n "$jobs" ]; then printf '%s\n' "$jobs" | sed 's/^/  /'; else echo "  none, or unknown"; fi
    else
      echo "Postgres: not running, or its counters could not be read"
    fi

    section "AdGuard's settings, as the worker sees them"
    local ag
    ag=$(compose exec -T worker node -e '
      const fs = require("node:fs");
      const auth = "Basic " + Buffer.from(process.env.ADGUARD_USER + ":" + fs.readFileSync(process.env.ADGUARD_PASSWORD_FILE, "utf8").trim()).toString("base64");
      const get = (p) => fetch(new URL(p, process.env.ADGUARD_URL), { headers: { authorization: auth }, redirect: "manual", signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))));
      (async () => {
        const [dns, ql, st, f, s] = await Promise.all(["/control/dns_info", "/control/querylog/config", "/control/stats/config", "/control/filtering/status", "/control/stats"].map((p) => get(p).catch((e) => ({ error: e.message }))));
        const lists = (f.filters ?? []).filter((x) => x.enabled);
        console.log("mode: " + process.env.ADGUARD_MODE);
        console.log("DNS cache: " + dns.cache_size + " bytes, optimistic " + dns.cache_optimistic + ", upstream mode " + dns.upstream_mode + ", rate limit " + dns.ratelimit);
        console.log("query log: enabled " + ql.enabled + ", kept " + ql.interval / 3600000 + " h");
        console.log("statistics: enabled " + st.enabled + ", kept " + st.interval / 3600000 + " h");
        console.log("filter lists on: " + lists.length + ", rules " + lists.reduce((a, x) => a + (x.rules_count ?? 0), 0) + ", update every " + f.interval + " h");
        for (const x of lists) console.log("  " + x.rules_count + " rules: " + x.name);
        console.log("queries in the statistics period: " + s.num_dns_queries + ", blocked " + s.num_blocked_filtering + ", average answer " + Math.round((s.avg_processing_time ?? 0) * 1000) + " ms");
      })().catch((e) => console.log("could not read: " + e.message));
    ' 2>/dev/null)
    if [ -n "$ag" ]; then printf '%s\n' "$ag"; else echo "unknown (the worker is not running, or AdGuard is not set up)"; fi
  } 2>&1 | tee "$out"
  local rc=${PIPESTATUS[0]}
  echo
  echo "saved: $out"
  return "$rc"
}
