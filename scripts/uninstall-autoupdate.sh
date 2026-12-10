#!/bin/zsh
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Hushblock contributors
# Removes the weekly Hushblock update job.
launchctl bootout "gui/$(id -u)/com.hushblock.update" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/com.hushblock.update.plist"
echo "Auto-update removed."
