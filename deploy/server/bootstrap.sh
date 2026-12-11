#!/usr/bin/env bash
# One-time server setup for automatic deploys. Run as root:
#   sudo bash bootstrap.sh "<public key of the GitHub Actions deploy key>"
#
# - creates a `deploy` user that can only receive releases (forced command,
#   no shell, no port forwarding, no pty)
# - moves the current site into /srv/photography/releases/<timestamp>-initial
#   and points /var/www/photography at /srv/photography/current
# Safe to run again: it never deletes a release.
set -euo pipefail
PUBKEY="${1:?usage: bootstrap.sh '<ssh public key>'}"
HERE="$(cd "$(dirname "$0")" && pwd)"
BASE=/srv/photography
WEBROOT=/var/www/photography

id deploy >/dev/null 2>&1 || useradd --system --create-home --home-dir /home/deploy --shell /bin/bash deploy
usermod -p '*' deploy   # no password, but not "locked", so key logins work

install -o root -g root -m 0755 "$HERE/receive-release.sh" /usr/local/bin/photography-receive-release

install -d -o deploy -g deploy -m 0755 "$BASE" "$BASE/releases"
install -d -o deploy -g deploy -m 0700 /home/deploy/.ssh
echo "command=\"/usr/local/bin/photography-receive-release\",restrict $PUBKEY" > /home/deploy/.ssh/authorized_keys
chown deploy:deploy /home/deploy/.ssh/authorized_keys
chmod 0600 /home/deploy/.ssh/authorized_keys

# First run: the web root is still a plain folder. Turn it into the first release.
if [[ -d "$WEBROOT" && ! -L "$WEBROOT" ]]; then
  first="$BASE/releases/$(date -u +%Y%m%dT%H%M%SZ)-initial"
  cp -a "$WEBROOT" "$first"
  chown -R deploy:deploy "$first"
  ln -sfn "$first" "$BASE/current"
  chown -h deploy:deploy "$BASE/current"
  # Swap the folder for the symlink: two renames, a few microseconds apart.
  ln -sfn "$BASE/current" "$WEBROOT.new"
  mv "$WEBROOT" "$WEBROOT.pre-deploy"
  mv -T "$WEBROOT.new" "$WEBROOT"
  echo "Old web root kept at $WEBROOT.pre-deploy"
fi

nginx -t && systemctl reload nginx
echo "Done. Live release: $(readlink -f "$BASE/current")"
