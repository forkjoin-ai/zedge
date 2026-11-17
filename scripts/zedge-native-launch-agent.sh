#!/bin/sh
# zedge-native-launch-agent.sh — install/uninstall the NATIVE zedge launch agent.
#
# Labels:
#   ai.forkjoin.zedge.native   the native server process (gnosis-uring app mode)
#   ai.forkjoin.zedge.sidecar  the existing Node supervisor (disabled on install)
#
# install   stops the Node agent, loads the native one, prints status
# uninstall stops the native agent and restarts the Node agent if its plist exists
# status    prints both agents' load state and who owns the port
#
# Every install is reversible with uninstall; nothing is deleted.

set -eu

LABEL="ai.forkjoin.zedge.native"
OLD_LABEL="ai.forkjoin.zedge.sidecar"
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "${HERE}/../../.." && pwd)
UID_VALUE=$(id -u)
PLIST_DIR="${HOME}/Library/LaunchAgents"
PLIST_PATH="${PLIST_DIR}/${LABEL}.plist"
OLD_PLIST="${PLIST_DIR}/${OLD_LABEL}.plist"
RUNNER="${ROOT}/open-source/zedge/scripts/native-companion.sh"
PORT="${ZEDGE_COMPANION_PORT:-7331}"

usage() {
  echo "usage: $0 <install|uninstall|status>" >&2
  exit 64
}

port_owner() {
  lsof -nP -iTCP:"${PORT}" -sTCP:LISTEN 2>/dev/null | awk 'NR==2 {print $1" pid="$2}' || true
}

port_pids() {
  lsof -nP -iTCP:"${PORT}" -sTCP:LISTEN -t 2>/dev/null || true
}

# The Node supervisor's companion can outlive its launchd job (it was adopted as
# an unowned listener more than once). A cutover must actually free the port, so
# after booting the old label out we wait, and only then stop a leftover
# companion process that is provably the zedge one.
free_port() {
  [ -z "$(port_pids)" ] && return 0
  i=0
  while [ "${i}" -lt 40 ] && [ -n "$(port_pids)" ]; do
    i=$((i + 1))
    sleep 0.1
  done
  for pid in $(port_pids); do
    cmd=$(ps -p "${pid}" -o command= 2>/dev/null || true)
    comm=$(ps -p "${pid}" -o comm= 2>/dev/null || true)
    case "${cmd}" in
      *zedge*|*companion-supervisor.mjs*|*companion/src/index.ts*|*companion/dist/companion.mjs*)
        echo "zedge-native: stopping leftover companion pid ${pid}"
        kill "${pid}" 2>/dev/null || true
        ;;
      *)
        # macOS can hide a reparented child's argv ("(gnexec)"), so fall back to
        # the process name. gnosis-uring/gnexec ARE this stack, never a stranger.
        case "${comm}" in
          *gnosis-uring*|*gnexec*)
            echo "zedge-native: stopping leftover native pid ${pid} (${comm})"
            kill "${pid}" 2>/dev/null || true
            ;;
          *)
            echo "zedge-native: port ${PORT} held by unrelated pid ${pid}: ${cmd:-<unreadable>} (${comm})" >&2
            return 1
            ;;
        esac
        ;;
    esac
  done
  i=0
  while [ "${i}" -lt 40 ] && [ -n "$(port_pids)" ]; do
    i=$((i + 1))
    sleep 0.1
  done
  [ -z "$(port_pids)" ]
}

case "${1:-}" in
  install)
    BIN="${ZEDGE_URING_BIN:-${ROOT}/open-source/x-gnosis/gnosis-uring/target/release/gnosis-uring}"
    APP="${ROOT}/open-source/zedge/companion/src/native-app.ts"
    [ -x "${BIN}" ] || { echo "gnosis-uring missing at ${BIN}" >&2; exit 1; }
    [ -f "${APP}" ] || { echo "native app missing at ${APP}" >&2; exit 1; }
    [ -x "${RUNNER}" ] || { echo "runner missing: ${RUNNER}" >&2; exit 1; }
    mkdir -p "${PLIST_DIR}"
    cat > "${PLIST_PATH}" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${BIN}</string>
    <string>--port</string>
    <string>${PORT}</string>
    <string>--root</string>
    <string>${ROOT}</string>
    <string>--app-file</string>
    <string>${APP}</string>
    <string>--app-export</string>
    <string>handleRequest</string>
    <string>--sse-upstream-host</string>
    <string>127.0.0.1</string>
    <string>--sse-upstream-port</string>
    <string>${ZEDGE_SSE_UPSTREAM_PORT:-8080}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>WorkingDirectory</key>
  <string>${ROOT}</string>
  <key>StandardOutPath</key>
  <string>/tmp/zedge-native-launchd.out.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/zedge-native-launchd.err.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${HOME}</string>
    <key>AEON_ROOT</key>
    <string>${ROOT}</string>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>ZEDGE_COMPANION_PORT</key>
    <string>${PORT}</string>
    <key>ZEDGE_MOONSHINE_URL</key>
    <string>${ZEDGE_MOONSHINE_URL:-http://127.0.0.1:8080}</string>
    <key>GNEXEC_FETCH_TIMEOUT_MS</key>
    <string>900000</string>
    <!-- gnosis-async's spawn_blocking pool is FRF-width = GNOSIS_NUM_THREADS, and
         every SSE relay occupies one blocking worker for the whole stream. With the
         default width (CPU count, 6 here) four Zed streams + title retries saturate
         the pool: the listener accepts nothing new, health probes hang, and Zed's
         retries pile on more relays. 32 gives the relay lane real headroom while
         leaving compute work to the FRF scheduler. -->
    <key>GNOSIS_NUM_THREADS</key>
    <string>32</string>
  </dict>
</dict>
</plist>
PLIST
    chmod 644 "${PLIST_PATH}"
    echo "zedge-native: stopping ${OLD_LABEL} and any running native agent"
    launchctl bootout "gui/${UID_VALUE}/${OLD_LABEL}" 2>/dev/null || true
    launchctl bootout "user/${UID_VALUE}/${OLD_LABEL}" 2>/dev/null || true
    # The NATIVE label must also be booted out BEFORE freeing the port: its child
    # gnexec inherits the listening socket, so a reinstall otherwise finds the
    # port held by its own stack and aborts.
    launchctl bootout "gui/${UID_VALUE}/${LABEL}" 2>/dev/null || true
    launchctl bootout "user/${UID_VALUE}/${LABEL}" 2>/dev/null || true
    if ! free_port; then
      echo "zedge-native: could not free :${PORT}; aborting install" >&2
      exit 1
    fi
    echo "zedge-native: loading ${LABEL}"
    launchctl bootout "gui/${UID_VALUE}/${LABEL}" 2>/dev/null || true
    launchctl bootstrap "gui/${UID_VALUE}" "${PLIST_PATH}"
    launchctl kickstart -k "gui/${UID_VALUE}/${LABEL}" 2>/dev/null || true
    echo "zedge-native: installed; owner of :${PORT} is $(port_owner)"
    ;;
  uninstall)
    echo "zedge-native: stopping ${LABEL}"
    launchctl bootout "gui/${UID_VALUE}/${LABEL}" 2>/dev/null || true
    launchctl bootout "user/${UID_VALUE}/${LABEL}" 2>/dev/null || true
    rm -f "${PLIST_PATH}"
    if [ -f "${OLD_PLIST}" ]; then
      echo "zedge-native: restoring ${OLD_LABEL}"
      launchctl bootout "gui/${UID_VALUE}/${OLD_LABEL}" 2>/dev/null || true
      launchctl bootstrap "gui/${UID_VALUE}" "${OLD_PLIST}" 2>/dev/null || launchctl load -w "${OLD_PLIST}" 2>/dev/null || true
      launchctl kickstart -k "gui/${UID_VALUE}/${OLD_LABEL}" 2>/dev/null || true
    else
      echo "zedge-native: no ${OLD_LABEL} plist to restore"
    fi
    ;;
  status)
    echo "native agent:"
    launchctl print "gui/${UID_VALUE}/${LABEL}" 2>/dev/null | grep -E 'state =|pid =' || echo "  not loaded"
    echo "node agent:"
    launchctl print "gui/${UID_VALUE}/${OLD_LABEL}" 2>/dev/null | grep -E 'state =|pid =' || echo "  not loaded"
    echo "port :${PORT} owner: $(port_owner)"
    ;;
  *)
    usage
    ;;
esac
