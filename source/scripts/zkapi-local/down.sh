#!/usr/bin/env bash
# Stops the local zkAPI setup that up.sh started (client first, then the stack, which tears itself down).
for name in zkapi-client zkapi-client-route zkapi-client-judge zkapi-setup zkapi-setup-route zkapi-setup-judge zkapi-stack; do
    docker stop -t 30 "$name" >/dev/null 2>&1 && echo "stopped $name"
done
pkill -f 'tail -f .cache/setup' 2>/dev/null || true
exit 0
