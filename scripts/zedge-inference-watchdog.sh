#!/bin/sh
# zedge-inference-watchdog.sh - keeps the local inference tier un-wedged.
#
# HISTORY: the first version classified "busy with low CPU" as wedged and killed a
# live Zed turn: the station can hold low CPU while it waits on ranged tensor I/O
# from R2, so CPU is NOT a progress signal. The rule now is CONNECTION based:
#
#   busy (health != 200) + at least one ESTABLISHED client connection -> a request
#       is in flight; leave the tier alone no matter how slow it looks;
#   busy + ZERO client connections on two consecutive checks -> the request gate
#       is stale (the client is gone); restart station+shim.
#
# Boot grace and restart throttling are unchanged.

STATION_PORT=8000
SHIM_PORT=8080
STATION_LABEL=ai.forkjoin.zedge.inference.station
SHIM_LABEL=ai.forkjoin.zedge.inference.shim
UID_VALUE=$(id -u)
BOOT_GRACE_SECS=180
IDLE_STATE=/tmp/.zedge-inference-busy-idle-count
KICK_STATE=/tmp/.zedge-inference-watchdog.state

log() { echo "$(date '+%Y-%m-%dT%H:%M:%S') $*" >> /tmp/zedge-inference-watchdog.log; }
health() { curl -s -m 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$1/health" 2>/dev/null || echo 000; }
listen_pid() { lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null | head -1; }
client_conns() { lsof -nP -iTCP:"$1" 2>/dev/null | grep -c ESTABLISHED; }
# The TRUTH about "is a turn running": the native front holds one ESTABLISHED
# stream per in-flight SSE request to the shim. Station-side ESTABLISHED sockets
# are not a signal (the shim keeps HTTP keep-alives open while idle), which is
# what made the old timer kill a live turn.
shim_relays() { lsof -nP -iTCP:"${SHIM_PORT}" 2>/dev/null | grep -c ESTABLISHED; }
job_pid() { launchctl print "gui/$UID_VALUE/$1" 2>/dev/null | awk '/pid = /{print $3; exit}'; }
kp() { launchctl kickstart -k "gui/$UID_VALUE/$1" 2>/dev/null || true; }

uptime_secs() {
  raw=$(ps -p "$1" -o etime= 2>/dev/null | tr -d ' ')
  [ -n "$raw" ] || { echo 0; return; }
  days=0
  case "$raw" in
    *-*) days=$(printf '%s' "$raw" | cut -d- -f1); raw=$(printf '%s' "$raw" | cut -d- -f2) ;;
  esac
  a=$(printf '%s' "$raw" | cut -d: -f1)
  b=$(printf '%s' "$raw" | cut -d: -f2)
  if [ -n "$(printf '%s' "$raw" | cut -d: -f3)" ]; then
    echo $((days*86400 + a*3600 + b*60 + $(printf '%s' "$raw" | cut -d: -f3)))
  else
    echo $((days*86400 + a*60 + b))
  fi
}

throttled() {
  [ -f "$KICK_STATE" ] || return 1
  last=$(cat "$KICK_STATE" 2>/dev/null || echo 0)
  [ $(( $(date +%s) - last )) -lt "$BOOT_GRACE_SECS" ]
}

mark() { date +%s > "$KICK_STATE"; }
reset_idle() { echo 0 > "$IDLE_STATE"; }
bump_idle() { n=$(cat "$IDLE_STATE" 2>/dev/null || echo 0); echo $((n + 1)) > "$IDLE_STATE"; }
idle_count() { cat "$IDLE_STATE" 2>/dev/null || echo 0; }

station_pid=$(listen_pid "$STATION_PORT")
if [ -z "$station_pid" ]; then
  jp=$(job_pid "$STATION_LABEL")
  if [ -n "$jp" ]; then
    log "station has no listener yet (job pid $jp) - booting, skip"
  elif throttled; then
    log "station down, restart issued recently - waiting out boot grace"
  else
    log "station down (no listener, no job pid) - kickstart station+shim"
    mark; kp "$STATION_LABEL"; kp "$SHIM_LABEL"
  fi
  exit 0
fi

etime=$(uptime_secs "$station_pid")
if [ "$etime" -lt "$BOOT_GRACE_SECS" ] 2>/dev/null; then
  log "station pid $station_pid uptime $etime s below grace - skip"
  exit 0
fi

code=$(health "$STATION_PORT")
if [ "$code" = "200" ]; then
  reset_idle
  shim_code=$(health "$SHIM_PORT")
  if [ "$shim_code" != "200" ]; then
    if [ -z "$(listen_pid "$SHIM_PORT")" ] && ! throttled; then
      log "station healthy, shim $shim_code - kickstart shim"
      mark; kp "$SHIM_LABEL"
      # launchd's node can hang opening scripts under ~/Documents; fall back to
      # starting the same shim from our own shell (the watchdog's cwd is
      # ~/.edgework, which is not TCC-blocked).
      sleep 20
      if [ "$(health "${SHIM_PORT}")" != "200" ]; then
        if [ -x "${HOME}/.edgework/bin/zedge-shim-start.sh" ]; then
          log "shim still down after kickstart - starting outside launchd"
          "${HOME}/.edgework/bin/zedge-shim-start.sh" >>/tmp/zedge-inference-watchdog.log 2>&1 || true
        fi
      fi
    else
      log "station healthy, shim $shim_code (booting/recent kick) - wait"
    fi
  else
    # BOOT WARMUP: the first generation after a station restart pays Metal shader/
    # weight cold start (~100 s even for a short prompt). Warm the GPU lane and the
    # host path once per station pid so the operator's first turn doesn't eat it.
    warm_marker="/tmp/.zedge-warm-${station_pid}"
    if [ ! -f "$warm_marker" ]; then
      log "station healthy (pid $station_pid) - warming Metal/host lane once"
      warm_code=$(curl -s -m 240 -N -o /dev/null -w '%{http_code}' \
        -X POST "http://127.0.0.1:${SHIM_PORT}/v1/chat/completions" \
        -H 'Content-Type: application/json' \
        -d '{"model":"gnosis-local","messages":[{"role":"user","content":"warmup"}],"stream":true,"max_tokens":1,"disable_thinking":true}' \
        2>/dev/null || echo 000)
      log "warmup result=$warm_code"
      echo "$warm_code" > "$warm_marker" 2>/dev/null || true
    fi
  fi
  exit 0
fi

relays=$(shim_relays)
if [ "${relays:-0}" -gt 0 ] 2>/dev/null; then
  reset_idle
  rm -f /tmp/.zedge-inference-busy-since
  log "station $code with $relays active shim relay(s) - request in flight, leave it alone"
  exit 0
fi
rm -f /tmp/.zedge-inference-busy-since

bump_idle
n=$(idle_count)
if [ "$n" -lt 2 ]; then
  log "station $code with no client connections (seen $n/2) - observing before restart"
  exit 0
fi
if throttled; then
  log "station $code stale gate (idle $n), restart issued recently - wait"
  exit 0
fi
log "station $code with a stale gate and no clients (idle $n) - restart station+shim"
mark; reset_idle
kp "$STATION_LABEL"; kp "$SHIM_LABEL"
