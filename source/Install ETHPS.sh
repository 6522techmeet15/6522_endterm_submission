#!/bin/sh
# Double-click to install ETHPS on Linux (or run: sh "Install ETHPS.sh"). It finds Node.js 22, or
# downloads it for your user only, then opens the setup in your browser. Nothing else happens here.
cd "$(dirname "$0")" || exit 1

# A double-click from the file manager often runs this with no window (#325): open one, so the installer's
# messages are visible and closing the window stops setup. When no terminal is found, setup still runs:
# the setup page shows each step's progress and errors itself.
if [ ! -t 1 ] && [ -z "${ETHPS_IN_TERMINAL:-}" ]; then
  export ETHPS_IN_TERMINAL=1
  self="$(pwd)/Install ETHPS.sh"
  for term in x-terminal-emulator gnome-terminal kgx konsole xfce4-terminal mate-terminal tilix alacritty kitty xterm; do
    command -v "$term" >/dev/null 2>&1 || continue
    case "$term" in
      gnome-terminal | kgx | tilix) exec "$term" -- sh "$self" ;;
      xfce4-terminal | mate-terminal) exec "$term" -x sh "$self" ;;
      *) exec "$term" -e sh "$self" ;;
    esac
  done
fi

# sh ./ethps: works even when unpacking dropped the executable bit (some unzip tools, FAT/NTFS drives).
ETHPS_INSTALL_NODE=yes sh ./ethps setup-page
code=$?
# In a window opened just for this, keep it open after a failure so its message can be read.
if [ "$code" -ne 0 ] && [ -n "${ETHPS_IN_TERMINAL:-}" ] && [ -t 0 ]; then
  printf "\nSetup stopped. Press Enter to close this window."
  read -r _
fi
exit "$code"
