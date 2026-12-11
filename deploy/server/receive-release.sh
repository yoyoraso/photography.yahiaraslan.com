#!/usr/bin/env bash
# Forced command for the `deploy` user's SSH key (see authorized_keys).
# The key can run nothing else. Commands, passed as the SSH command line:
#
#   deploy <id>   read a .tar.gz of the built site on stdin, unpack it into a
#                 new release folder and switch the site to it atomically
#   rollback      switch back to the previous release
#   status        print the live release and the ones kept on disk
#
# Layout: /srv/photography/releases/<timestamp>-<id>/   one folder per release
#         /srv/photography/current -> releases/...       what nginx serves
#         /var/www/photography     -> /srv/photography/current
set -euo pipefail
umask 022

BASE=/srv/photography
RELEASES="$BASE/releases"
KEEP=5

read -r cmd arg extra <<<"${SSH_ORIGINAL_COMMAND:-}"
[[ -z "${extra:-}" ]] || { echo "unexpected arguments" >&2; exit 2; }

log() { logger -t photography-deploy -- "$*"; echo "$*"; }

switch_to() { # atomic: build a new symlink, then rename it over the old one
  ln -sfn "$1" "$BASE/current.tmp"
  mv -Tf "$BASE/current.tmp" "$BASE/current"
}

case "${cmd:-}" in
  deploy)
    [[ "${arg:-}" =~ ^[0-9a-f]{7,40}$ ]] || { echo "release id must be a git sha" >&2; exit 2; }
    dir="$RELEASES/$(date -u +%Y%m%dT%H%M%SZ)-$arg"
    mkdir -p "$dir"
    trap 'rm -rf "$dir"' ERR
    tar -xzf - -C "$dir" --no-same-owner --no-same-permissions --touch
    # Refuse anything that does not look like the built site.
    [[ -s "$dir/index.html" && -d "$dir/img" ]] || { echo "upload has no index.html or img/" >&2; exit 3; }
    if find "$dir" -type l | grep -q .; then echo "symlinks are not allowed in a release" >&2; exit 3; fi
    chmod -R u=rwX,go=rX "$dir"
    trap - ERR
    switch_to "$dir"
    log "deployed $(basename "$dir")"
    # Keep the newest $KEEP releases.
    ls -1d "$RELEASES"/*/ | sort | head -n -"$KEEP" | xargs -r rm -rf
    ;;
  rollback)
    live=$(readlink -f "$BASE/current")
    prev=$(ls -1d "$RELEASES"/*/ | sed 's:/$::' | sort | grep -B1 -x "$live" | head -n1)
    [[ -n "$prev" && "$prev" != "$live" ]] || { echo "no older release to roll back to" >&2; exit 4; }
    switch_to "$prev"
    log "rolled back to $(basename "$prev")"
    ;;
  status)
    echo "live: $(basename "$(readlink -f "$BASE/current")")"
    ls -1 "$RELEASES"
    ;;
  *)
    echo "usage: deploy <sha> | rollback | status" >&2
    exit 2
    ;;
esac
