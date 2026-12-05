#!/bin/sh
# Double-click to remove ETHPS from this Mac (it is not signed: the first time, System Settings > Privacy &
# Security > Open Anyway). It opens a page in your browser that asks what to keep (your settings, the local
# model, the tools ETHPS installed) before it removes anything (#328). Keep this window open until it is done.
cd "$(dirname "$0")" || exit 1
sh ./ethps uninstall-page
code=$?
if [ "$code" -ne 0 ]; then
  printf "\nThe uninstall stopped. Press Enter to close this window."
  read -r _
fi
exit "$code"
