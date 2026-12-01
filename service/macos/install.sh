#!/bin/bash
# Install, upgrade or remove Manifold as a launchd daemon (macOS).
# NOT TESTED ON macOS: written and reviewed on Linux; try it on a test machine first.
#
# Run it from the unpacked release folder (manifold-<version>/), in Terminal:
#     sudo ./service/macos/install.sh              install (or upgrade) and start; settings and data are kept
#     sudo ./service/macos/install.sh --uninstall  stop and remove the daemon and the app; KEEP settings and data
#     sudo ./service/macos/install.sh --uninstall --purge   also delete settings, data, logs and the _manifold user
#     ./service/macos/install.sh --dry-run [...]   print every action without doing anything
#
# Install: checks Node.js 20.19+; creates the hidden user _manifold; copies the app to
# /usr/local/manifold; writes /usr/local/etc/manifold/manifold.env (mode 0600) with a fresh access
# token if it does not exist yet, and prints the token once; installs
# /Library/LaunchDaemons/com.manifold.server.plist and starts it; waits for /ready; prints the address.
#
# Files: app /usr/local/manifold, settings /usr/local/etc/manifold/manifold.env,
# data /usr/local/var/manifold, log /usr/local/var/log/manifold/manifold.log.

set -euo pipefail

LABEL=com.manifold.server
PLIST=/Library/LaunchDaemons/$LABEL.plist
APP_DIR=/usr/local/manifold
CONF_DIR=/usr/local/etc/manifold
ENV_FILE=$CONF_DIR/manifold.env
DATA_DIR=/usr/local/var/manifold
LOG_DIR=/usr/local/var/log/manifold
SERVICE_USER=_manifold
SRC_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)

MODE=install
DRY_RUN=0
PURGE=0
for arg in "$@"; do
  case $arg in
    --uninstall) MODE=uninstall ;;
    --purge) PURGE=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --upgrade) MODE=install ;; # installing over an existing copy is the upgrade
    -h | --help) sed -n '2,19p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "install.sh: unknown option '$arg'" >&2; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*"; }
die() { printf 'install.sh: %s\n' "$*" >&2; exit 1; }
run() { if [ "$DRY_RUN" = 1 ]; then printf '[dry-run] %s\n' "$(printf '%q ' "$@")"; else "$@"; fi; }

if [ "$DRY_RUN" = 0 ] && [ "$(id -u)" -ne 0 ]; then die "run me with sudo: sudo $0 $*"; fi
if [ "$DRY_RUN" = 0 ] && [ "$(uname -s)" != Darwin ]; then die "this script is for macOS (on Linux use service/linux/install.sh)"; fi

stop_daemon() {
  if [ "$DRY_RUN" = 1 ] || launchctl print "system/$LABEL" >/dev/null 2>&1; then
    run launchctl bootout "system/$LABEL" || true
  fi
}

if [ "$MODE" = uninstall ]; then
  stop_daemon
  run rm -f "$PLIST"
  run rm -rf "$APP_DIR"
  if [ "$PURGE" = 1 ]; then
    run rm -rf "$CONF_DIR" "$DATA_DIR" "$LOG_DIR"
    if [ "$DRY_RUN" = 1 ] || dscl . -read "/Users/$SERVICE_USER" >/dev/null 2>&1; then
      run dscl . -delete "/Users/$SERVICE_USER" || true
      run dscl . -delete "/Groups/$SERVICE_USER" || true
    fi
    say "Removed the daemon, the app, the settings, the data, the logs and the user $SERVICE_USER."
  else
    say "Removed the daemon and the app. Kept $CONF_DIR and $DATA_DIR; installing again picks them up."
  fi
  exit 0
fi

# ---- checks -------------------------------------------------------------------------------
NODE_BIN=$(command -v node 2>/dev/null || true)
[ -n "$NODE_BIN" ] || die "Node.js was not found. Install Node.js 20.19 or newer (the macOS installer from https://nodejs.org, LTS), then run me again."
case $NODE_BIN in
  /Users/*) die "Node.js is installed in a home folder ($NODE_BIN, for example by nvm); the service user cannot use it. Install it with the nodejs.org installer (it goes to /usr/local/bin), then run me again." ;;
esac
"$NODE_BIN" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>20||(a===20&&b>=19)?0:1)' ||
  die "Node.js $("$NODE_BIN" --version) is too old: Manifold needs 20.19 or newer."
for f in server/index.js server/node_modules bin/manifold service/macos/com.manifold.server.plist; do
  [ -e "$SRC_DIR/$f" ] || die "$SRC_DIR does not look like a Manifold release folder ($f is missing)."
done
VERSION=$(cat "$SRC_DIR/VERSION" 2>/dev/null || "$NODE_BIN" -p "require('$SRC_DIR/server/package.json').version")
say "Node.js $("$NODE_BIN" --version) at $NODE_BIN; installing Manifold $VERSION"

# ---- service user (hidden, no login, no home) ------------------------------------------------
if [ "$DRY_RUN" = 1 ] || ! dscl . -read "/Users/$SERVICE_USER" >/dev/null 2>&1; then
  # A free id below 500 (system range) used by neither a user nor a group.
  uid=300
  if [ "$DRY_RUN" = 0 ]; then
    used=$( (dscl . -list /Users UniqueID; dscl . -list /Groups PrimaryGroupID) | awk '{print $2}')
    while printf '%s\n' "$used" | grep -qx "$uid"; do uid=$((uid + 1)); done
  fi
  run dscl . -create "/Groups/$SERVICE_USER" PrimaryGroupID "$uid"
  run dscl . -create "/Users/$SERVICE_USER" UniqueID "$uid"
  run dscl . -create "/Users/$SERVICE_USER" PrimaryGroupID "$uid"
  run dscl . -create "/Users/$SERVICE_USER" UserShell /usr/bin/false
  run dscl . -create "/Users/$SERVICE_USER" NFSHomeDirectory /var/empty
  run dscl . -create "/Users/$SERVICE_USER" RealName "Manifold service"
  run dscl . -create "/Users/$SERVICE_USER" IsHidden 1
fi

# ---- app, folders, settings ------------------------------------------------------------------
stop_daemon
run rm -rf "$APP_DIR.new"
run mkdir -p "$APP_DIR.new/client"
for item in server bin service VERSION LICENSE CHANGELOG.md INSTALL.txt manifold.env.example; do
  if [ -e "$SRC_DIR/$item" ]; then run cp -R "$SRC_DIR/$item" "$APP_DIR.new/"; fi
done
if [ -d "$SRC_DIR/client/dist" ]; then run cp -R "$SRC_DIR/client/dist" "$APP_DIR.new/client/"; fi
run rm -rf "$APP_DIR.new/server/data" "$APP_DIR.new/data"
run chown -R root:wheel "$APP_DIR.new"
run chmod -R go-w "$APP_DIR.new"
run rm -rf "$APP_DIR"
run mv "$APP_DIR.new" "$APP_DIR"

run mkdir -p "$CONF_DIR" "$DATA_DIR" "$LOG_DIR"
run chown "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR" "$LOG_DIR"
run chmod 0700 "$DATA_DIR"
run chmod 0750 "$LOG_DIR"
TOKEN_CREATED=""
if [ -f "$ENV_FILE" ]; then
  say "keeping the existing settings file $ENV_FILE"
else
  TOKEN_CREATED=$("$NODE_BIN" -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")
  content="# Manifold settings. Change a value, then: sudo launchctl kickstart -k system/$LABEL
# Every setting is explained in $APP_DIR/manifold.env.example.

# Access token: the web page asks for it once. Keep it secret.
MANIFOLD_AUTH_TOKEN=$TOKEN_CREATED

# Port of the web page and the API.
PORT=5000"
  if [ "$DRY_RUN" = 1 ]; then
    say "[dry-run] write $ENV_FILE (mode 0600, owner $SERVICE_USER):"
    printf '%s\n' "$content" | sed 's/^/[dry-run]   | /'
  else
    umask 077
    printf '%s\n' "$content" > "$ENV_FILE"
  fi
fi
# The daemon runs as _manifold and reads the settings file itself (bin/manifold), so it owns it.
run chown "$SERVICE_USER:$SERVICE_USER" "$ENV_FILE"
run chmod 0600 "$ENV_FILE"

# ---- launchd ----------------------------------------------------------------------------------
if [ "$DRY_RUN" = 1 ]; then
  say "[dry-run] write $PLIST from service/macos/com.manifold.server.plist with MANIFOLD_NODE=$NODE_BIN"
else
  sed "s#__NODE__#$NODE_BIN#" "$SRC_DIR/service/macos/com.manifold.server.plist" > "$PLIST"
  chown root:wheel "$PLIST"
  chmod 0644 "$PLIST"
  plutil -lint "$PLIST" >/dev/null || die "$PLIST is not a valid property list"
fi
run launchctl bootstrap system "$PLIST"
run launchctl enable "system/$LABEL"

# ---- wait until it answers ----------------------------------------------------------------------
port=$(sed -n 's/^[[:space:]]*PORT[[:space:]]*=[[:space:]]*//p' "$ENV_FILE" 2>/dev/null | tail -n 1 | tr -d '\r"' || true)
port=${port:-5000}
if [ "$DRY_RUN" = 0 ]; then
  ok=0
  for _ in $(seq 1 60); do
    if "$NODE_BIN" -e "fetch(process.argv[1]).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" "http://127.0.0.1:$port/ready" 2>/dev/null; then ok=1; break; fi
    sleep 1
  done
  if [ "$ok" != 1 ]; then
    tail -n 30 "$LOG_DIR/manifold.log" 2>/dev/null || true
    die "Manifold did not become ready; see the log above ($LOG_DIR/manifold.log)."
  fi
fi

ip=$(ipconfig getifaddr en0 2>/dev/null || true)
say ""
say "Manifold $VERSION is running (launchd daemon $LABEL)."
say "  Open:      http://${ip:-<this Mac>}:$port   (from this Mac: http://localhost:$port)"
if [ -n "$TOKEN_CREATED" ]; then
  say "  Token:     $TOKEN_CREATED"
  say "             The web page asks for it once. It is stored in $ENV_FILE and is not shown again: copy it now."
else
  say "  Token:     unchanged, in $ENV_FILE"
fi
say "  Settings:  $ENV_FILE   (then: sudo launchctl kickstart -k system/$LABEL)"
say "  Data:      $DATA_DIR"
say "  Log:       $LOG_DIR/manifold.log"
