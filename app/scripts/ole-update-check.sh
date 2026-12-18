#!/bin/sh
# Ole: is the update feed healthy? Read-only: checks that the newest release on solo-io/ole has a complete,
# consistent latest-mac.yml, so every installed copy can update to it (#26). Add --full to download the release and
# verify checksums, signature and feed address too.
set -e
cd "$(dirname "$0")/.."
node scripts/release-check.mjs feed
if [ "$1" = --full ]; then
  # fail closed: without the signing identity the certificate check would have nothing to compare against
  # OLE_SIGN=devid once releases are signed with the Developer ID (OLE.md, "The signing certificate")
  if [ "${OLE_SIGN:-local}" = devid ]; then
    IDENTITY=$(security find-identity -v -p codesigning | awk '/\(HMW8588H8U\)"$/ { print $2 }')
  else
    IDENTITY=$(security find-identity -v -p codesigning | awk '/"Ole Local"$/ { print $2 }')
  fi
  [ "${#IDENTITY}" = 40 ] || { echo 'The signing identity is missing (OLE.md); cannot verify the signature' >&2; exit 1; }
  TAG=$(node scripts/release-check.mjs newest)
  [ -n "$TAG" ] || { echo 'no published release to verify' >&2; exit 1; }
  node scripts/release-check.mjs verify "$TAG" "$IDENTITY"
fi
