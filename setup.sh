#!/usr/bin/env bash
# BugSnap setup for macOS and Linux. Run it from the BugSnap folder:
#
#   ./setup.sh             install what is missing, start BugSnap in the background, open the setup page
#   ./setup.sh --check     only report what is installed; change nothing
#   ./setup.sh --restart   restart the background server (after an update)
#   ./setup.sh --uninstall stop the background server and remove its auto-start
#
# Safe to run again at any time. Windows: use setup.cmd instead.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER="$ROOT/server"
EXTENSION="$ROOT/extension"
DATA="$SERVER/data"
# No server/.env yet on a first install: sed fails, and with pipefail that must not stop setup.
PORT="$(sed -n 's/^[[:space:]]*PORT[[:space:]]*=[[:space:]]*\([0-9]*\).*/\1/p' "$SERVER/.env" 2>/dev/null | tail -1 || true)"
PORT="${PORT:-4800}"
MIN_NODE="22.9.0"
LABEL="com.bugsnap.server"
OS="$(uname -s)"
MODE="${1:-}"

bold() { printf '\n\033[1m%s\033[0m\n' "$1"; }
ok() { printf '  \033[32mOK\033[0m  %s\n' "$1"; }
todo() { printf '  \033[33m..\033[0m  %s\n' "$1"; }
fail() { printf '  \033[31m!!\033[0m  %s\n\n' "$1"; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

version_ge() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" = "$2" ]; }
node_version() { have node && node -p 'process.versions.node' 2>/dev/null || true; }
server_up() { have curl && [ "$(curl -fsS -m 2 "http://127.0.0.1:$PORT/healthz" 2>/dev/null)" = "ok" ]; }

pkg_install() { # pkg_install <brew name> <apt name> <dnf name> <pacman name>
  if [ "$OS" = "Darwin" ]; then
    have brew || fail "Homebrew is needed to install $1. Get it from https://brew.sh, then run setup again."
    brew install "$1"
  elif have apt-get; then sudo apt-get update -qq && sudo apt-get install -y "$2"
  elif have dnf; then sudo dnf install -y "$3"
  elif have pacman; then sudo pacman -S --noconfirm "$4"
  else fail "Install $1 with your package manager, then run setup again."
  fi
}

# ---------------------------------------------------------------- background service
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UNIT_DIR="$HOME/.config/systemd/user"
UNIT="$UNIT_DIR/bugsnap.service"

service_installed() {
  if [ "$OS" = "Darwin" ]; then [ -f "$PLIST" ]; else [ -f "$UNIT" ]; fi
}

service_install() {
  local node; node="$(command -v node)"
  mkdir -p "$DATA"
  if [ "$OS" = "Darwin" ]; then
    mkdir -p "$(dirname "$PLIST")"
    cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$node</string><string>--env-file-if-exists=.env</string><string>src/index.js</string></array>
  <key>WorkingDirectory</key><string>$SERVER</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$(dirname "$node"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$DATA/server.log</string>
  <key>StandardErrorPath</key><string>$DATA/server.log</string>
</dict>
</plist>
EOF
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$PLIST"
  else
    have systemctl || fail "systemd was not found. Start the server yourself: cd server && npm start"
    mkdir -p "$UNIT_DIR"
    cat >"$UNIT" <<EOF
[Unit]
Description=BugSnap server
After=network-online.target

[Service]
WorkingDirectory=$SERVER
ExecStart=$node --env-file-if-exists=.env src/index.js
Environment=PATH=$(dirname "$node"):/usr/local/bin:/usr/bin:/bin
Restart=always
RestartSec=5
StandardOutput=append:$DATA/server.log
StandardError=append:$DATA/server.log

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload
    systemctl --user enable --now bugsnap.service
    # Keep it running after you log out (ignored where not allowed).
    have loginctl && loginctl enable-linger "$USER" 2>/dev/null || true
  fi
}

service_restart() {
  if [ "$OS" = "Darwin" ]; then launchctl kickstart -k "gui/$(id -u)/$LABEL"
  else systemctl --user restart bugsnap.service; fi
}

service_remove() {
  if [ "$OS" = "Darwin" ]; then
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
  elif have systemctl; then
    systemctl --user disable --now bugsnap.service 2>/dev/null || true
    rm -f "$UNIT"
    systemctl --user daemon-reload
  fi
}

case "$MODE" in
  --uninstall)
    service_remove
    echo "BugSnap auto-start removed and the background server stopped. Your recordings stay in $DATA."
    exit 0 ;;
  --restart)
    service_installed || fail "BugSnap is not set up yet. Run ./setup.sh first."
    service_restart
    echo "BugSnap server restarting."
    exit 0 ;;
  ""|--check) ;;
  *) fail "Unknown option $MODE. Use --check, --restart or --uninstall." ;;
esac
CHECK=0; [ "$MODE" = "--check" ] && CHECK=1

printf '\n  \033[1mBugSnap setup\033[0m\n  %s\n' "$ROOT"

# ---------------------------------------------------------------- 1. Node.js and ffmpeg
bold "[1/4] Node.js and ffmpeg"
NODE_V="$(node_version)"
if [ -n "$NODE_V" ] && version_ge "$NODE_V" "$MIN_NODE"; then ok "Node.js $NODE_V"
elif [ $CHECK = 1 ]; then todo "Node.js $MIN_NODE or newer is needed (found: ${NODE_V:-none})"
else
  todo "Installing Node.js..."
  if [ "$OS" = "Darwin" ]; then pkg_install node nodejs nodejs nodejs
  else
    # Distribution packages are often too old; NodeSource has current LTS builds.
    if have apt-get; then curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs
    elif have dnf; then curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash - && sudo dnf install -y nodejs
    else pkg_install node nodejs nodejs nodejs; fi
  fi
  NODE_V="$(node_version)"
  { [ -n "$NODE_V" ] && version_ge "$NODE_V" "$MIN_NODE"; } || fail "Node.js $MIN_NODE or newer is still missing. Install it from https://nodejs.org and run setup again."
  ok "Node.js $NODE_V installed"
fi

if have ffmpeg; then ok "ffmpeg ($(command -v ffmpeg))"
elif [ $CHECK = 1 ]; then todo "ffmpeg is missing (needed for smooth seeking, thumbnails and trimming)"
else
  todo "Installing ffmpeg..."
  pkg_install ffmpeg ffmpeg ffmpeg-free ffmpeg
  have ffmpeg || fail "ffmpeg is still missing. Install it and run setup again."
  ok "ffmpeg installed"
fi

# ---------------------------------------------------------------- 2. packages and .env
bold "[2/4] Server packages"
if [ $CHECK = 1 ]; then
  [ -d "$SERVER/node_modules/express" ] && ok "Packages installed" || todo "Packages not installed yet"
else
  (cd "$SERVER" && npm ci --omit=dev --no-audit --no-fund --loglevel=error) || fail "Installing packages failed (see above). Check your internet connection and run setup again."
  ok "Packages installed"
  if [ ! -f "$SERVER/.env" ]; then
    cp "$SERVER/.env.example" "$SERVER/.env"
    chmod 600 "$SERVER/.env"
    ok "Created server/.env (settings are made on the setup page; you rarely need this file)"
  fi
fi

# ---------------------------------------------------------------- 3. background server
bold "[3/4] Background server (starts when you log in)"
if [ $CHECK = 1 ]; then
  service_installed && ok "Auto-start is on" || todo "Auto-start is not set up yet"
  server_up && ok "Server running on port $PORT" || todo "Server not running on port $PORT"
else
  if ! server_up && have lsof && lsof -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    fail "Port $PORT is used by another program. Close it, or set PORT in server/.env, then run setup again."
  fi
  if service_installed; then service_install; service_restart; else service_install; fi
  for _ in $(seq 1 40); do server_up && break; sleep 1; done
  server_up || fail "The server did not start. See $DATA/server.log"
  ok "Server running at http://localhost:$PORT"
fi

# ---------------------------------------------------------------- 4. the rest happens in the browser
bold "[4/4] Finish in your browser"
if [ $CHECK = 1 ]; then echo "  Setup page: http://localhost:$PORT/setup"; echo; exit 0; fi
if [ "$OS" = "Darwin" ]; then open "http://localhost:$PORT/setup"; printf '%s' "$EXTENSION" | pbcopy 2>/dev/null || true
elif have xdg-open; then xdg-open "http://localhost:$PORT/setup" >/dev/null 2>&1 || true; fi
ok "Opened the setup page (http://localhost:$PORT/setup)"
cat <<EOF

  Next: load the browser extension (the setup page shows these steps too):
    1. Open chrome://extensions  (Brave: brave://extensions, Edge: edge://extensions)
    2. Turn on "Developer mode" (top right)
    3. Click "Load unpacked" and choose this folder:
       $EXTENSION

EOF
