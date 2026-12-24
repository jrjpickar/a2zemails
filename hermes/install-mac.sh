#!/bin/bash
# Runs the Hermes bid worker at sign-in on this Mac. Opens no port. Undo: bash hermes/install-mac.sh --remove
set -euo pipefail
label=com.a2z.hermes.bids
home="$HOME/.a2z-hermes"
plist="$HOME/Library/LaunchAgents/$label.plist"
if [ "${1:-}" = "--remove" ]; then
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  rm -f "$plist"
  echo "The worker is off. Settings stay in $home."
  exit 0
fi
node=$(command -v node) || { echo "Install Node 22 or newer first."; exit 1; }
[ "$("$node" -p 'Number(process.versions.node.split(".")[0])')" -ge 22 ] || { echo "Node 22 or newer is needed. Found $("$node" -v)."; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$home" "$(dirname "$plist")"
chmod 700 "$home"
cp "$here/worker.mjs" "$home/worker.mjs"
if [ ! -f "$home/worker.env" ]; then
  cp "$here/worker.env.example" "$home/worker.env"
  chmod 600 "$home/worker.env"
  echo "Fill in $home/worker.env, then run this again."
  exit 0
fi
chmod 600 "$home/worker.env"
"$node" --env-file="$home/worker.env" "$home/worker.mjs" --check || { echo "The check failed. Nothing was started."; exit 1; }
cat > "$plist" <<XML
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$label</string>
<key>ProgramArguments</key><array><string>$node</string><string>--env-file=$home/worker.env</string><string>$home/worker.mjs</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>30</integer>
<key>StandardOutPath</key><string>$home/worker.log</string><key>StandardErrorPath</key><string>$home/worker.log</string>
</dict></plist>
XML
launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$plist"
echo "The worker is on. Log: $home/worker.log"
