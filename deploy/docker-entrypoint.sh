#!/bin/sh
# Starts as root only long enough to hand the Docker secrets to the unprivileged `node` user, then
# drops to it for good. Compose mounts secrets with the host file's owner and mode (root, 0600),
# which `node` could not read. The copies live on a tmpfs, never in the image or on disk.
#
# The order matters (ADR 0030). Root here has only CHOWN, FOWNER, SETUID and SETGID: no
# DAC_OVERRIDE or DAC_READ_SEARCH, so it cannot read or list a folder it no longer owns. So every
# file is set to 0400 and handed to node first, each by name, while root still owns the folder,
# and the folder itself is handed over and closed (0500) last. Nothing runs after that as root.
set -eu

if [ "$(id -u)" = "0" ]; then
  if [ -d /run/secrets ]; then
    mkdir -p /run/app-secrets
    for f in /run/secrets/*; do
      [ -f "$f" ] || continue
      copy="/run/app-secrets/${f##*/}"
      cp "$f" "$copy"
      chmod 0400 "$copy"
      chown node:node "$copy"
    done
    chown node:node /run/app-secrets
    chmod 0500 /run/app-secrets
  fi
  exec setpriv --reuid=node --regid=node --init-groups -- "$@"
fi

exec "$@"
