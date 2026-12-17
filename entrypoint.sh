#!/bin/sh
set -e
# First boot only: seed the WhatsApp session files from the image into the
# volume so the bridge starts already paired. Once the volume holds them the
# seed directory can be dropped from the repo.
if [ -d /seed ] && [ -z "$(ls -A /data 2>/dev/null | grep -v '^lost+found$' || true)" ]; then
  echo "seeding /data from /seed"
  cp -a /seed/. /data/
  chmod 700 /data || true
fi
exec node src/main.js "$@"
