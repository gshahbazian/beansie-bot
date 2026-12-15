#!/usr/bin/env bash
set -euo pipefail
shopt -u patsub_replacement 2>/dev/null || true

LABEL="com.beansie-bot.server"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(realpath "$SCRIPT_DIR/..")"
TEMPLATE="$REPO_ROOT/launchd/$LABEL.plist.template"
APP="$HOME/Applications/Beansie.app"
AGENTS_DIR="$HOME/Library/LaunchAgents"
LOGS_DIR="$HOME/Library/Logs"
TARGET="$AGENTS_DIR/$LABEL.plist"
DOMAIN="gui/$(id -u)"
SERVICE="$DOMAIN/$LABEL"
BOOTOUT_WAIT_SECONDS=25

usage() {
  cat <<USAGE
Usage: scripts/install-launchd.sh [--dry-run | --uninstall]

  (no flag)    Build and sign Beansie.app and install the $LABEL LaunchAgent.
               Set IDENTITY if there isn't exactly one Apple Development identity.
  --dry-run    Render and validate the plist, print it, and change nothing.
  --uninstall  Stop the LaunchAgent and remove its plist.
USAGE
}

if [ "$#" -gt 1 ]; then
  usage >&2
  exit 64
fi

mode="install"
case "${1:-}" in
  "") ;;
  --dry-run) mode="dry-run" ;;
  --uninstall) mode="uninstall" ;;
  -h | --help)
    usage
    exit 0
    ;;
  *)
    usage >&2
    exit 64
    ;;
esac

xml_escape() {
  local value="$1"
  value="${value//&/&amp;}"
  value="${value//</&lt;}"
  value="${value//>/&gt;}"
  value="${value//\"/&quot;}"
  value="${value//\'/&apos;}"
  printf '%s' "$value"
}

sed_replacement() {
  printf '%s' "$(xml_escape "$1")" | sed -e 's/[\\|&]/\\&/g'
}

wait_for_bootout() {
  local waited=0
  while launchctl print "$SERVICE" >/dev/null 2>&1; do
    if [ "$waited" -ge "$BOOTOUT_WAIT_SECONDS" ]; then
      echo "error: $SERVICE is still loaded after ${BOOTOUT_WAIT_SECONDS}s" >&2
      return 1
    fi
    sleep 1
    waited=$((waited + 1))
  done
}

stop_service() {
  launchctl bootout "$SERVICE" >/dev/null 2>&1 || true
  wait_for_bootout
}

if [ "$mode" = "uninstall" ]; then
  stop_service
  rm -f "$TARGET"
  echo "Removed $LABEL ($TARGET)."
  exit 0
fi

if ! command -v node >/dev/null 2>&1; then
  echo "error: node is not on PATH" >&2
  exit 1
fi
NODE_BIN="$(cd "$REPO_ROOT" && node -p process.execPath)"
NODE_BIN_DIR="$(dirname "$NODE_BIN")"

login_path="$(env -i HOME="$HOME" USER="$USER" zsh -lic 'echo $PATH' </dev/null 2>/dev/null | tail -n 1 || true)"
if [ -z "$login_path" ]; then
  echo "warning: could not read the login shell PATH; using the default PATH" >&2
  login_path="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
fi
service_path="$NODE_BIN_DIR"
IFS=: read -ra login_dirs <<<"$login_path"
for dir in "${login_dirs[@]}"; do
  case "$dir" in
    "" | */fnm_multishells/*) continue ;;
  esac
  case ":$service_path:" in
    *":$dir:"*) continue ;;
  esac
  service_path+=":$dir"
done

extra_env=""
add_env() {
  extra_env+="    <key>$(xml_escape "$1")</key>"$'\n'"    <string>$(xml_escape "$2")</string>"$'\n'
}
if [ -n "${CONFIG_PATH:-}" ]; then
  add_env CONFIG_PATH "$CONFIG_PATH"
fi
while IFS= read -r name; do
  add_env "$name" "${!name}"
done < <(compgen -e | grep '^OTEL_' | sort || true)

render() {
  sed \
    -e "s|__PATH__|$(sed_replacement "$service_path")|g" \
    -e "s|__REPO_ROOT__|$(sed_replacement "$REPO_ROOT")|g" \
    -e "s|__HOME__|$(sed_replacement "$HOME")|g" \
    "$TEMPLATE" |
    EXTRA_ENV="$extra_env" awk '{ if ($0 ~ /__EXTRA_ENV__/) printf "%s", ENVIRON["EXTRA_ENV"]; else print }' \
      >"$1"
  plutil -lint "$1" >/dev/null
}

if [ "$mode" = "dry-run" ]; then
  rendered="$(mktemp "${TMPDIR:-/tmp}/$LABEL.XXXXXX")"
  trap 'rm -f "$rendered"' EXIT
  render "$rendered"
  plutil -lint "$rendered" >&2
  cat "$rendered"
  exit 0
fi

if [ "${IDENTITY:-}" = "-" ]; then
  echo "The LaunchAgent requires a persistent signing identity." >&2
  exit 1
fi
mkdir -p "$AGENTS_DIR" "$LOGS_DIR" "$HOME/Applications"
stage="$(mktemp -d "$HOME/Applications/.beansie-install.XXXXXX")"
cleanup() {
  if [ -d "$stage/previous.app" ] && [ ! -d "$APP" ]; then
    echo "Previous app preserved at $stage/previous.app" >&2
    return
  fi
  rm -rf "$stage"
}
trap cleanup EXIT
render "$stage/agent.plist"
"$SCRIPT_DIR/build-launcher.sh" "$stage/Beansie.app" "$REPO_ROOT" "$NODE_BIN"

replace=true
if [ -e "$APP" ] || [ -L "$APP" ]; then
  if [ -L "$APP" ] || ! codesign --verify --strict -R="identifier \"$LABEL\"" "$APP"; then
    echo "Refusing to replace an unrecognized app at $APP." >&2
    exit 1
  fi
  requirement="$(codesign -d -r- "$APP" 2>&1 | sed -n 's/^designated => //p')"
  if [ -z "$requirement" ] || ! codesign --verify -R="$requirement" "$stage/Beansie.app"; then
    echo "New signature does not match the installed Beansie identity. Check IDENTITY." >&2
    exit 1
  fi
  if cmp -s "$APP/Contents/Info.plist" "$stage/Beansie.app/Contents/Info.plist"; then
    replace=false
  fi
fi

was_loaded=false
if launchctl print "$SERVICE" >/dev/null 2>&1; then was_loaded=true; fi
if [ -f "$TARGET" ]; then cp -p "$TARGET" "$stage/previous.plist"; fi
stop_service
rollback() {
  trap - ERR
  if "$replace" && [ ! -d "$stage/Beansie.app" ]; then
    mv "$APP" "$stage/failed.app"
  fi
  if [ -d "$stage/previous.app" ]; then mv "$stage/previous.app" "$APP"; fi
  if [ -f "$stage/previous.plist" ]; then
    mv -f "$stage/previous.plist" "$TARGET"
    if "$was_loaded"; then launchctl bootstrap "$DOMAIN" "$TARGET"; fi
  else
    rm -f "$TARGET"
  fi
  exit 1
}
trap rollback ERR
if "$replace"; then
  if [ -d "$APP" ]; then mv "$APP" "$stage/previous.app"; fi
  mv "$stage/Beansie.app" "$APP"
fi
mv -f "$stage/agent.plist" "$TARGET"
launchctl enable "$SERVICE"
launchctl bootstrap "$DOMAIN" "$TARGET"
trap - ERR

cat <<CHECKLIST
Installed $LABEL ($TARGET).
Logs: $LOGS_DIR/beansie-bot.stdout.log, $LOGS_DIR/beansie-bot.stderr.log

One-time macOS host checklist:
  1. Keep Discord and provider settings in ~/.config/beansie-bot/config.yaml (or set CONFIG_PATH
     before installing), since launchd does not load your shell profile.
  2. Keep the Mac mini awake: sudo pmset -a sleep 0 disksleep 0 autorestart 1
  3. Grant Full Disk Access to $APP in System Settings -> Privacy & Security ->
     Full Disk Access. Run scripts/beansie restart after granting access. Confirm "Allow in
     the Background" under Login Items. Re-run setup after upgrading Node.
  4. A user LaunchAgent ($DOMAIN) starts at GUI login, which OpenCode Browse's browser
     extension needs. Unattended recovery after a power cut requires Automatic Login (which
     requires FileVault off); with FileVault on, log in manually after an outage.
  5. Deploy, restart, or try a branch with scripts/beansie (deploy, restart, try).
CHECKLIST
