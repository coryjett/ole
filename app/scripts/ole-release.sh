#!/bin/sh
# Ole: build the locally signed Mac app and publish it to github.com/solo-io/ole, the feed installed copies
# update from (electron-builder.yml publish block). Safe by construction (#26):
#   1. the version must be above every published release, or installed copies would never move to it;
#   2. the build's own update files are checked before anything is uploaded;
#   3. the release is created as a DRAFT, everything is uploaded, then downloaded again and verified
#      (checksums, the "Ole Local" certificate installed copies trust, feed solo-io/ole, version);
#   4. only a verified draft is published; a failed check deletes the draft, so nothing half-made is ever public;
#   5. the live feed is checked once more after publishing.
# Bump "version" in app/package.json first. Never delete the newest release: ship a higher version instead.
# OLE_SIGN picks the signing identity (OLE.md, "The signing certificate"):
#   OLE_SIGN=local (the default): the "Ole Local" certificate in the login keychain;
#   OLE_SIGN=devid: the Developer ID Application certificate of team HMW8588H8U, notarized and stapled (scripts/release-mac.sh).
# Either way, before anything is uploaded the build is checked against the designated requirement of the newest release
# and of the newest full release, the copies that will update to it: a build they would refuse is never published.
set -e
cd "$(dirname "$0")/.."
REPO=solo-io/ole
VERSION=$(node -p "require('./package.json').version")
TAG="v$VERSION"
# a version like 0.1.0-alpha.1 is published as a GitHub pre-release
case "$VERSION" in *-*) PRE=--prerelease ;; *) PRE= ;; esac
OLE_SIGN=${OLE_SIGN:-local}
case "$OLE_SIGN" in
  local)
    IDENTITY=$(security find-identity -v -p codesigning | awk '/"Ole Local"$/ { print $2 }')
    [ "${#IDENTITY}" = 40 ] || { echo 'The "Ole Local" signing identity is missing: installed copies only accept updates signed by it (OLE.md)' >&2; exit 1; } ;;
  devid)
    IDENTITY=$(security find-identity -v -p codesigning | awk '/\(HMW8588H8U\)"$/ { print $2 }')
    [ "${#IDENTITY}" = 40 ] || { echo 'The Developer ID Application identity of team HMW8588H8U is missing (OLE.md)' >&2; exit 1; }
    [ "${YOGURT_NOTARIZE:-1}" != 0 ] || { echo 'a Developer ID release must be notarized' >&2; exit 1; } ;;
  *) echo "OLE_SIGN is local or devid, not $OLE_SIGN" >&2; exit 1 ;;
esac
gh release view "$TAG" --repo "$REPO" >/dev/null 2>&1 && { echo "$TAG already exists (as a release or a draft); bump the version" >&2; exit 1; }
node scripts/release-check.mjs newer "$VERSION" "$REPO"
if [ "${OLE_SKIP_BUILD:-0}" != 1 ]; then
  # the build's secrets from the login keychain (the Google Calendar client, the PostHog key); a missing one warns and
  # the release builds without it
  . scripts/ole-build-env.sh
  if [ "$OLE_SIGN" = local ]; then
    OLE_SIGN=local YOGURT_SIGN_ID='Ole Local' YOGURT_NOTARIZE=0 sh scripts/release-mac.sh
  else
    OLE_SIGN=devid sh scripts/release-mac.sh
  fi
fi
grep -q "^version: $VERSION\$" dist/latest-mac.yml || { echo "dist/latest-mac.yml is not for $VERSION; rebuild" >&2; exit 1; }
# the copies on the newest release and on the newest full release accept this build (their designated requirement)
node scripts/release-check.mjs accepted dist/mac-arm64/Ole.app "$REPO"
git fetch -q origin main
# the commit the tag points at: main by default; a release candidate built from a branch passes OLE_RELEASE_TARGET
TARGET=${OLE_RELEASE_TARGET:-$(git rev-parse origin/main)}
gh release create "$TAG" --repo "$REPO" --draft --target "$TARGET" --title "Ole $VERSION" $PRE --notes "${OLE_NOTES:-Ole $VERSION}" \
  dist/latest-mac.yml dist/Ole-*.dmg dist/Ole-*.zip dist/*.blockmap
if ! node scripts/release-check.mjs verify "$TAG" "$IDENTITY" "$REPO"; then
  gh release delete "$TAG" --repo "$REPO" --yes
  echo "$TAG was not published: the draft failed verification and was deleted" >&2
  exit 1
fi
gh release edit "$TAG" --repo "$REPO" --draft=false $PRE >/dev/null
node scripts/release-check.mjs feed "$REPO"
echo "published $TAG"
