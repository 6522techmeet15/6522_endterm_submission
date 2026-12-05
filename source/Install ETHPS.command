#!/bin/sh
# Double-click to install ETHPS on macOS. The first time, macOS refuses to open it because it is not
# signed: click Done, then System Settings > Privacy & Security > Open Anyway (right-click > Open no longer
# works since macOS 15). It finds Node.js 22, or downloads it for your user only, then opens the setup in
# your browser. Keep this window open until setup is finished.
cd "$(dirname "$0")" || exit 1
ETHPS_INSTALL_NODE=yes sh ./ethps setup-page
code=$?
# Keep the window open after a failure so its message can be read (as Uninstall ETHPS.command does).
if [ "$code" -ne 0 ]; then
  printf "\nSetup stopped. Press Enter to close this window."
  read -r _
fi
exit "$code"
