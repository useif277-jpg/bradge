#!/bin/sh
set -e
STATE_DIR="${STATE_DIR:-/data}"
export STATE_DIR
# Railway mounts the volume as root; make sure the directory exists and is
# only readable by the service. Both steps are best effort: a volume we cannot
# tighten is still private to the service, and the app only warns.
mkdir -p "$STATE_DIR" 2>/dev/null || true
chmod 700 "$STATE_DIR" 2>/dev/null || true
# First boot only: seed the WhatsApp session files from the image into the
# volume so the bridge starts already paired.
if [ -d /seed ] && [ -z "$(ls -A "$STATE_DIR" 2>/dev/null | grep -v '^lost+found$' || true)" ]; then
  echo "seeding $STATE_DIR from /seed"
  cp -a /seed/. "$STATE_DIR"/ 2>/dev/null || true
  chmod 700 "$STATE_DIR" 2>/dev/null || true
fi
exec node src/main.js "$@"
