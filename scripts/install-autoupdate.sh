#!/bin/zsh
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Hushblock contributors
# Installs a LaunchAgent that rebuilds Hushblock's filter lists every Monday at 10:00.
# The extension notices the new build within an hour and reloads itself.
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$(command -v node)"
PLIST="$HOME/Library/LaunchAgents/com.hushblock.update.plist"
mkdir -p "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.hushblock.update</string>
  <key>ProgramArguments</key>
  <array><string>$NODE</string><string>$ROOT/build/compile.mjs</string></array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>StartCalendarInterval</key>
  <dict><key>Weekday</key><integer>1</integer><key>Hour</key><integer>10</integer><key>Minute</key><integer>0</integer></dict>
  <key>StandardOutPath</key><string>$ROOT/build/update.log</string>
  <key>StandardErrorPath</key><string>$ROOT/build/update.log</string>
</dict>
</plist>
PL
launchctl bootout "gui/$(id -u)/com.hushblock.update" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Installed. Running one update now to test..."
launchctl kickstart "gui/$(id -u)/com.hushblock.update"
sleep 15
tail -3 "$ROOT/build/update.log"
echo "If the log shows 'Operation not permitted', grant Full Disk Access to $NODE"
echo "(System Settings > Privacy & Security > Full Disk Access), or move the project out of Desktop/Documents/Downloads."
