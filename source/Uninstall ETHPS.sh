#!/bin/sh
# Double-click to remove ETHPS from this computer (Linux), or run: sh "Uninstall ETHPS.sh". It opens a page
# in your browser that asks what to keep (your settings, the local model, the tools ETHPS installed) before
# it removes anything (#328).
cd "$(dirname "$0")" || exit 1

# A double-click from the file manager often runs this with no window: open one, so its messages are
# visible and closing the window stops the page (as Install ETHPS.sh does). When no terminal is found, the
# page still opens: it shows each step itself.
if [ ! -t 1 ] && [ -z "${ETHPS_IN_TERMINAL:-}" ]; then
  export ETHPS_IN_TERMINAL=1
  self="$(pwd)/Uninstall ETHPS.sh"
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
sh ./ethps uninstall-page
code=$?
# In a window opened just for this, keep it open after a failure so its message can be read.
if [ "$code" -ne 0 ] && [ -n "${ETHPS_IN_TERMINAL:-}" ] && [ -t 0 ]; then
  printf "\nThe uninstall stopped. Press Enter to close this window."
  read -r _
fi
exit "$code"
