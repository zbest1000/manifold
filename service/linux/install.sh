#!/usr/bin/env bash
# Install, upgrade or remove Manifold as a systemd service (Linux).
#
# Run it from the unpacked release folder (manifold-<version>/):
#     sudo ./service/linux/install.sh              install (or repair) and start
#     sudo ./service/linux/install.sh --upgrade    replace the app with this folder, keep settings and data, restart
#     sudo ./service/linux/install.sh --uninstall  stop and remove the service and the app; KEEP settings and data
#     sudo ./service/linux/install.sh --uninstall --purge   also delete settings, data and the manifold user
#     ./service/linux/install.sh --dry-run [...]   print every action without doing anything (no root needed)
#
# What it does (install): checks it runs as root and that Node.js 20.19+ is installed system-wide;
# creates the system user "manifold"; copies the app to /opt/manifold; writes
# /etc/manifold/manifold.env (mode 0600) with a freshly generated access token if that file does not
# exist yet, and prints the token once; installs and enables manifold.service; waits until Manifold
# answers on /ready and prints the address to open. Running it again is safe: an existing settings
# file is never overwritten.
#
# Files: app /opt/manifold, settings /etc/manifold/manifold.env, data /var/lib/manifold,
# unit /etc/systemd/system/manifold.service, log: journalctl -u manifold.

set -euo pipefail

APP_DIR=/opt/manifold
CONF_DIR=/etc/manifold
ENV_FILE=$CONF_DIR/manifold.env
DATA_DIR=/var/lib/manifold
UNIT_FILE=/etc/systemd/system/manifold.service
DROPIN_DIR=/etc/systemd/system/manifold.service.d
SERVICE_USER=manifold
MIN_NODE_MAJOR=20
MIN_NODE_MINOR=19

SRC_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)

MODE=install
DRY_RUN=0
PURGE=0
for arg in "$@"; do
  case $arg in
    --upgrade) MODE=upgrade ;;
    --uninstall) MODE=uninstall ;;
    --purge) PURGE=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h | --help) sed -n '2,21p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "install.sh: unknown option '$arg' (try --help)" >&2; exit 2 ;;
  esac
done
if [ "$PURGE" = 1 ] && [ "$MODE" != uninstall ]; then
  echo "install.sh: --purge only goes with --uninstall" >&2
  exit 2
fi

say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
die() { printf 'install.sh: %s\n' "$*" >&2; exit 1; }

# run CMD...: execute, or print it in --dry-run mode.
run() {
  if [ "$DRY_RUN" = 1 ]; then
    printf '[dry-run] %s\n' "$(printf '%q ' "$@")"
  else
    "$@"
  fi
}

# write_file PATH MODE OWNER:GROUP < content: atomic write of a small file, or print it in --dry-run mode.
write_file() {
  local path=$1 mode=$2 owner=$3 tmp
  if [ "$DRY_RUN" = 1 ]; then
    printf '[dry-run] write %s (mode %s, owner %s):\n' "$path" "$mode" "$owner"
    sed 's/^/[dry-run]   | /'
    return
  fi
  tmp=$(mktemp "$path.XXXXXX")
  cat > "$tmp"
  chmod "$mode" "$tmp"
  chown "$owner" "$tmp"
  mv -f "$tmp" "$path"
}

require_root() {
  if [ "$DRY_RUN" = 0 ] && [ "$(id -u)" -ne 0 ]; then
    die "run me as root, for example: sudo $0 $*"
  fi
}

require_systemd() {
  if [ "$DRY_RUN" = 1 ]; then return; fi
  command -v systemctl >/dev/null 2>&1 || die "systemctl was not found: this script needs a Linux system that uses systemd."
  [ -d /run/systemd/system ] || die "systemd is not running on this machine (no /run/systemd/system). Use Docker (service/docker) or run bin/manifold directly."
}

# Node.js: system-wide (the service user cannot use a node installed under /root or /home).
find_node() {
  NODE_BIN=$(command -v node 2>/dev/null || true)
  [ -n "$NODE_BIN" ] || die "Node.js was not found. Install Node.js ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} or newer system-wide (your distribution's package, or https://nodejs.org/en/download/package-manager), then run me again."
  NODE_BIN=$(readlink -f "$NODE_BIN")
  case $NODE_BIN in
    /root/* | /home/*) die "Node.js is installed under a home directory ($NODE_BIN, for example by nvm). The service account cannot use it there. Install Node.js system-wide (it must be under /usr or /opt), then run me again." ;;
  esac
  local v
  v=$("$NODE_BIN" -p 'process.versions.node')
  local major=${v%%.*} rest=${v#*.}
  local minor=${rest%%.*}
  if [ "$major" -lt "$MIN_NODE_MAJOR" ] || { [ "$major" -eq "$MIN_NODE_MAJOR" ] && [ "$minor" -lt "$MIN_NODE_MINOR" ]; }; then
    die "Node.js $v is too old: Manifold needs ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} or newer."
  fi
  say "Node.js $v at $NODE_BIN"
}

check_source() {
  for f in server/index.js server/package.json bin/manifold service/linux/manifold.service; do
    [ -e "$SRC_DIR/$f" ] || die "$SRC_DIR does not look like a Manifold release folder ($f is missing). Run me from the unpacked manifold-<version> folder."
  done
  [ -d "$SRC_DIR/server/node_modules" ] || die "$SRC_DIR/server/node_modules is missing. Use the release archive (manifold-<version>.tar.gz), which includes it, or run 'npm ci --omit=dev' in server/ first."
  [ -f "$SRC_DIR/client/dist/index.html" ] || say "warning: client/dist is missing: the API will work but not the web UI."
  VERSION=$(cat "$SRC_DIR/VERSION" 2>/dev/null || "$NODE_BIN" -p "require('$SRC_DIR/server/package.json').version")
}

create_user() {
  if id "$SERVICE_USER" >/dev/null 2>&1; then
    say "user $SERVICE_USER exists"
  else
    run useradd --system --user-group --home-dir "$DATA_DIR" --no-create-home --shell /usr/sbin/nologin --comment "Manifold service" "$SERVICE_USER"
  fi
}

# Copy the release folder to /opt/manifold, replacing an older copy as one step (new folder, then swap).
copy_app() {
  if [ "$SRC_DIR" = "$APP_DIR" ]; then
    say "already running from $APP_DIR: nothing to copy"
    return
  fi
  run rm -rf "$APP_DIR.new"
  run mkdir -p "$APP_DIR.new"
  for item in server bin service VERSION LICENSE CHANGELOG.md INSTALL.txt manifold.env.example; do
    if [ -e "$SRC_DIR/$item" ]; then run cp -a "$SRC_DIR/$item" "$APP_DIR.new/"; fi
  done
  if [ -d "$SRC_DIR/client/dist" ]; then
    run mkdir -p "$APP_DIR.new/client"
    run cp -a "$SRC_DIR/client/dist" "$APP_DIR.new/client/"
  fi
  # A data folder inside the release (from running bin/manifold by hand) is not part of the app.
  run rm -rf "$APP_DIR.new/server/data" "$APP_DIR.new/data"
  run chown -R root:root "$APP_DIR.new"
  run chmod -R u=rwX,go=rX "$APP_DIR.new"
  run chmod 0755 "$APP_DIR.new/bin/manifold"
  if [ -e "$APP_DIR" ] || [ "$DRY_RUN" = 1 ]; then
    run rm -rf "$APP_DIR.old"
    if [ -e "$APP_DIR" ]; then run mv "$APP_DIR" "$APP_DIR.old"; fi
  fi
  run mv "$APP_DIR.new" "$APP_DIR"
  run rm -rf "$APP_DIR.old"
}

new_token() {
  "$NODE_BIN" -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))"
}

write_env_file() {
  run mkdir -p "$CONF_DIR"
  run chmod 0755 "$CONF_DIR"
  if [ -f "$ENV_FILE" ]; then
    say "keeping the existing settings file $ENV_FILE"
    TOKEN_CREATED=""
    return
  fi
  TOKEN_CREATED=$(new_token)
  {
    printf '# Manifold settings, read by the manifold service (systemd EnvironmentFile).\n'
    printf '# Created by install.sh on %s. Change a value, then: sudo systemctl restart manifold\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf '# Every setting is explained in /opt/manifold/manifold.env.example.\n\n'
    printf '# Access token: the web page asks for it once. Keep it secret.\n'
    printf 'MANIFOLD_AUTH_TOKEN=%s\n\n' "$TOKEN_CREATED"
    printf '# Port of the web page and the API.\nPORT=5000\n'
  } | write_file "$ENV_FILE" 0600 root:root
}

install_unit() {
  run install -m 0644 -o root -g root "$SRC_DIR/service/linux/manifold.service" "$UNIT_FILE"
  run mkdir -p "$DROPIN_DIR"
  printf '# Written by install.sh: the Node.js program checked at install time.\n[Service]\nEnvironment=MANIFOLD_NODE=%s\n' "$NODE_BIN" |
    write_file "$DROPIN_DIR/10-node.conf" 0644 root:root
  run systemctl daemon-reload
}

env_value() { # env_value KEY DEFAULT: a value from the settings file
  local v=""
  if [ -r "$ENV_FILE" ]; then v=$(sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -n 1 | tr -d '\r"'"'"); fi
  printf '%s' "${v:-$2}"
}

wait_ready() {
  local port url i
  port=$(env_value PORT 5000)
  url="http://127.0.0.1:$port/ready"
  if [ "$DRY_RUN" = 1 ]; then
    say "[dry-run] wait until $url answers 200 (up to 60 s)"
    return
  fi
  for i in $(seq 1 60); do
    if "$NODE_BIN" -e "fetch(process.argv[1]).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" "$url" 2>/dev/null; then
      return 0
    fi
    if ! systemctl is-active --quiet manifold && [ "$i" -gt 5 ]; then break; fi
    sleep 1
  done
  say ""
  say "Manifold did not become ready. The last lines of its log:"
  journalctl -u manifold -n 30 --no-pager || true
  die "see the log above (full log: journalctl -u manifold)."
}

print_done() {
  local port token_set ip
  port=$(env_value PORT 5000)
  token_set=$(env_value MANIFOLD_AUTH_TOKEN "${TOKEN_CREATED:-}")
  ip=$(hostname -I 2>/dev/null | awk '{print $1}')
  say ""
  say "Manifold $VERSION is running as the 'manifold' service."
  if [ -n "$token_set" ]; then
    say "  Open:      http://${ip:-<this machine>}:$port   (from this machine: http://localhost:$port)"
  else
    say "  Open:      http://localhost:$port   (no token set: this machine only)"
  fi
  if [ -n "${TOKEN_CREATED:-}" ]; then
    say "  Token:     $TOKEN_CREATED"
    say "             The web page asks for it once. It is stored in $ENV_FILE (readable by root only)"
    say "             and is not shown again: copy it now."
  else
    say "  Token:     unchanged, in $ENV_FILE"
  fi
  say "  Settings:  $ENV_FILE   (then: sudo systemctl restart manifold)"
  say "  Data:      $DATA_DIR"
  say "  Log:       journalctl -u manifold -f"
}

do_install() {
  require_root "$@"
  require_systemd
  find_node
  check_source
  step "Installing Manifold $VERSION"
  create_user
  copy_app
  run install -d -m 0700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$DATA_DIR"
  write_env_file
  install_unit
  run systemctl enable manifold
  run systemctl restart manifold
  step "Waiting for Manifold to answer"
  wait_ready
  print_done
}

do_upgrade() {
  require_root "$@"
  require_systemd
  find_node
  check_source
  if [ "$DRY_RUN" = 0 ] && [ ! -f "$UNIT_FILE" ]; then die "Manifold is not installed here (no $UNIT_FILE). Run me without --upgrade to install."; fi
  step "Upgrading to Manifold $VERSION (settings and data are kept)"
  say "Back up $DATA_DIR first if you have not (see docs/wiki/Operations.md, Backup)."
  run systemctl stop manifold
  copy_app
  install_unit
  run systemctl start manifold
  step "Waiting for Manifold to answer"
  wait_ready
  TOKEN_CREATED=""
  print_done
}

do_uninstall() {
  require_root "$@"
  step "Removing the Manifold service"
  if [ "$DRY_RUN" = 1 ] || systemctl list-unit-files manifold.service >/dev/null 2>&1; then
    run systemctl disable --now manifold || true
  fi
  run rm -f "$UNIT_FILE"
  run rm -rf "$DROPIN_DIR"
  run systemctl daemon-reload || true
  run rm -rf "$APP_DIR" "$APP_DIR.new" "$APP_DIR.old"
  if [ "$PURGE" = 1 ]; then
    run rm -rf "$DATA_DIR" "$CONF_DIR"
    if id "$SERVICE_USER" >/dev/null 2>&1 || [ "$DRY_RUN" = 1 ]; then run userdel "$SERVICE_USER" || true; fi
    say "Removed the service, the app, the settings ($CONF_DIR), the data ($DATA_DIR) and the user $SERVICE_USER."
  else
    say "Removed the service and the app. Kept the settings ($CONF_DIR) and the data ($DATA_DIR);"
    say "installing again picks them up. To delete them too: $0 --uninstall --purge"
  fi
}

case $MODE in
  install) do_install "$@" ;;
  upgrade) do_upgrade "$@" ;;
  uninstall) do_uninstall "$@" ;;
esac
