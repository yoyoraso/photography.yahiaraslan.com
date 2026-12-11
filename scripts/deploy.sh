#!/usr/bin/env bash
# Build the site and deploy it to the server, from a clean git checkout.
#
#   scripts/deploy.sh             build, upload, switch, check; roll back if the check fails
#   scripts/deploy.sh rollback    switch the site back to the previous release
#   scripts/deploy.sh status      show the live release and the ones kept
#
# Needs DEPLOY_HOST and DEPLOY_KEY (path to the deploy user's private key),
# from the environment or from .deploy.env (git-ignored).
set -euo pipefail
cd "$(dirname "$0")/.."
[[ -f .deploy.env ]] && source .deploy.env
: "${DEPLOY_HOST:?set DEPLOY_HOST (in .deploy.env)}"
: "${DEPLOY_KEY:?set DEPLOY_KEY to the deploy private key path (in .deploy.env)}"
SITE_URL="${SITE_URL:-https://photography.yahiaraslan.com}"

remote() { ssh -i "$DEPLOY_KEY" -o IdentitiesOnly=yes -o BatchMode=yes "deploy@$DEPLOY_HOST" "$@"; }

case "${1:-deploy}" in
  rollback|status) remote "$1"; exit ;;
  deploy) ;;
  *) echo "usage: $0 [deploy|rollback|status]" >&2; exit 2 ;;
esac

# Only deploy committed work, so the live version always matches a commit.
if [[ -n "$(git status --porcelain)" ]]; then
  echo "Uncommitted changes; commit them first:" >&2; git status --short >&2; exit 1
fi
sha=$(git rev-parse HEAD)

npm run build
if grep -rln '{{' dist --include='*.html'; then echo "unreplaced placeholder in the files above" >&2; exit 1; fi
echo "$sha" > dist/version.txt

echo "Deploying ${sha:0:12} to $DEPLOY_HOST"
tar -C dist -czf - . | remote "deploy ${sha:0:12}" 2> >(grep -v 'time stamp' >&2)

# Smoke test: the new version is served and the pages answer.
for i in 1 2 3 4 5; do
  live=$(curl -fsS "$SITE_URL/version.txt?nocache=$RANDOM" || true)
  [[ "$live" == "$sha" ]] && break
  sleep 2
done
ok=1
[[ "$live" == "$sha" ]] || { echo "live version is '$live', expected $sha" >&2; ok=0; }
home=$(curl -fsS "$SITE_URL/" || true); [[ "$home" == *'Quiet moments'* ]] || { echo "homepage check failed" >&2; ok=0; }
for page in $(sed -n 's:.*<loc>\(.*\)</loc>.*:\1:p' dist/sitemap.xml); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "$page")
  [[ "$code" == 200 ]] || { echo "$page returned $code" >&2; ok=0; }
done

if [[ $ok == 1 ]]; then
  echo "Live: $SITE_URL (${sha:0:12})"
else
  echo "Smoke test failed, rolling back" >&2
  remote rollback
  exit 1
fi
