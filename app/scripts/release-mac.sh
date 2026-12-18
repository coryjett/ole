#!/bin/sh
# Signed (+ notarized) Mac installer to share: app/dist/Ole-mac-arm64.dmg
# Needs the Developer ID certificate in the keychain and, to notarize, a notarytool profile:
#   xcrun notarytool store-credentials yogurt-notary --apple-id <Apple ID> --team-id 2JNSQVN3N8
# YOGURT_NOTARIZE=0 signs and checks without sending anything to Apple (a build to try on this Mac).
# YOGURT_FUSES=0 leaves Electron's fuses as they come (the inspector on), for the local debugging only: never share it.
# Builds into dist/ only: with another output folder electron-builder packs the whole project.
# To build while a copy from dist/ is running, run this in a separate checkout (git worktree).
# Ole: OLE_SIGN picks how an Ole build is signed (scripts/ole-release.sh sets it):
#   OLE_SIGN=local (or YOGURT_SIGN_ID='Ole Local'): the self-signed "Ole Local" certificate, never notarized;
#   OLE_SIGN=devid: the Developer ID Application certificate of team HMW8588H8U, hardened runtime, notarized with the
#     App Store Connect API key (~/.appstoreconnect/private_keys/AuthKey_WFZBB7MTVV.p8, its issuer id read from the
#     keychain item ole-notary-issuer at run time and never printed) and stapled. YOGURT_NOTARIZE=0 skips Apple (a try only).
# Both sign the app with the bridge designated requirement (scripts/designated-requirement.cjs): a copy on 0.1.8-rc.3
# or later accepts an update signed with either identity; an "Ole Local" build is also checked against the requirement
# of copies older than that, so they accept it too.
set -e
ID="${YOGURT_SIGN_ID:-Christian Mathiesen (2JNSQVN3N8)}"
LOCAL=0
MODE=yogurt
if [ "${OLE_SIGN:-}" = devid ]; then
  MODE=devid
elif [ "$ID" = 'Ole Local' ] || [ "${OLE_SIGN:-}" = local ]; then
  [ "${YOGURT_NOTARIZE:-1}" = 0 ] || { echo 'Ole Local requires YOGURT_NOTARIZE=0' >&2; exit 1; }
  ID='Ole Local'
  MODE=local
  LOCAL=1
elif [ -n "${OLE_SIGN:-}" ]; then
  echo "OLE_SIGN is local or devid, not $OLE_SIGN" >&2; exit 1
fi
# scripts/sign.cjs reads it: the bridge requirement on Ole's own builds
[ "$MODE" = yogurt ] || export OLE_SIGN="$MODE"
cd "$(dirname "$0")/.."
REQ_BRIDGE=$(node scripts/designated-requirement.cjs bridge)
REQ_LEGACY=$(node scripts/designated-requirement.cjs legacy)
PROFILE="${YOGURT_NOTARY_PROFILE:-yogurt-notary}"
APP=dist/mac-arm64/Ole.app
set --
if [ "$LOCAL" = 1 ]; then
  # Pin the exact certificate; never silently fall back to ad-hoc or a different signer.
  CERT=$(security find-identity -v -p codesigning | awk '/"Ole Local"$/ { print $2 }')
  [ "${#CERT}" = 40 ] || { echo 'Create exactly one valid Ole Local code-signing identity.' >&2; exit 1; }
  LOCAL_DIR=$(mktemp -d "${TMPDIR:-/tmp}/ole-local-sign.XXXXXX")
  trap 'rm -rf "$LOCAL_DIR"' EXIT
  for ent in mac mac.inherit; do
    cp "build/entitlements.$ent.plist" "$LOCAL_DIR/$ent.plist"
    # Without an Apple Team ID, library validation rejects Electron's native libraries.
    /usr/libexec/PlistBuddy -c 'Add :com.apple.security.cs.disable-library-validation bool true' "$LOCAL_DIR/$ent.plist"
  done
  node - "$LOCAL_DIR" <<'JS' > "$LOCAL_DIR/config.json"
const path = require('node:path')
const dir = process.argv[2]
console.log(JSON.stringify({ extends: path.resolve('electron-builder.yml'), forceCodeSigning: true,
  mac: { identity: 'Ole Local', notarize: false, entitlements: path.join(dir, 'mac.plist'),
    entitlementsInherit: path.join(dir, 'mac.inherit.plist') } }))
JS
  set -- --config "$LOCAL_DIR/config.json"
fi
if [ "$MODE" = devid ]; then
  # Pin the exact certificate by its SHA-1, as with Ole Local; team HMW8588H8U, never another Developer ID
  CERT=$(security find-identity -v -p codesigning | awk '/\(HMW8588H8U\)"$/ { print $2 }')
  [ "${#CERT}" = 40 ] || { echo 'Install exactly one valid Developer ID Application identity of team HMW8588H8U.' >&2; exit 1; }
  ID=$CERT
  NOTARIZE_JSON=false
  if [ "${YOGURT_NOTARIZE:-1}" != 0 ]; then
    export APPLE_API_KEY="${OLE_NOTARY_KEY:-$HOME/.appstoreconnect/private_keys/AuthKey_WFZBB7MTVV.p8}"
    export APPLE_API_KEY_ID="${OLE_NOTARY_KEY_ID:-WFZBB7MTVV}"
    [ -f "$APPLE_API_KEY" ] || { echo "The App Store Connect API key is missing: $APPLE_API_KEY" >&2; exit 1; }
    APPLE_API_ISSUER=$(security find-generic-password -s ole-notary-issuer -a ole -w 2>/dev/null) || { echo 'The notary issuer id is missing from the keychain (ole-notary-issuer)' >&2; exit 1; }
    export APPLE_API_ISSUER
    # electron-builder prefers an Apple ID or a keychain profile over the API key: only the key here
    unset APPLE_ID APPLE_APP_SPECIFIC_PASSWORD APPLE_TEAM_ID APPLE_KEYCHAIN_PROFILE
    NOTARIZE_JSON=true
  fi
  DEVID_DIR=$(mktemp -d "${TMPDIR:-/tmp}/ole-devid-sign.XXXXXX")
  trap 'rm -rf "$DEVID_DIR"' EXIT
  # the entitlements in electron-builder.yml as they are: with a Team ID, library validation accepts Electron's libraries
  node - "$CERT" "$NOTARIZE_JSON" <<'JS' > "$DEVID_DIR/config.json"
const path = require('node:path')
console.log(JSON.stringify({ extends: path.resolve('electron-builder.yml'), forceCodeSigning: true,
  mac: { identity: process.argv[2], hardenedRuntime: true, notarize: process.argv[3] === 'true' } }))
JS
  set -- --config "$DEVID_DIR/config.json"
fi
rm -rf dist
node scripts/notification-native.mjs
sh scripts/native.sh
npx electron-vite build
EXTRA=""
# Electron's own defaults, fuse by fuse (the config file sets them; -c can't remove a setting)
[ "${YOGURT_FUSES:-1}" = 0 ] && EXTRA="-c.electronFuses.runAsNode=true -c.electronFuses.enableNodeOptionsEnvironmentVariable=true -c.electronFuses.enableNodeCliInspectArguments=true -c.electronFuses.onlyLoadAppFromAsar=false -c.electronFuses.enableEmbeddedAsarIntegrityValidation=false"
CSC_NAME="$ID" npx electron-builder --mac --publish never "$@" $EXTRA
node scripts/mac-uuid.cjs "$APP"
# the app holds only the built code: a source folder inside means the build settings weren't applied
node scripts/asar-check.mjs "$APP/Contents/Resources/app.asar"
# the packaged notes engine starts and loads its dependencies (a local build is checked on release CI instead)
if [ "$LOCAL" = 0 ]; then npx electron scripts/engine-smoke.cjs "$APP/Contents/Resources/app.asar"; fi
codesign --verify --deep --strict "$APP"
verify_identity() {
  if [ "$MODE" != yogurt ]; then
    # the pinned certificate signed it (Ole Local, or the Developer ID of team HMW8588H8U)
    codesign --verify --strict -R="certificate leaf = H\"$CERT\"" "$1"
    if [ "$MODE" = devid ]; then codesign -dv "$1" 2>&1 | grep -q 'TeamIdentifier=HMW8588H8U' || { echo "$1 isn't signed with the Developer ID of team HMW8588H8U" >&2; exit 1; }; fi
    dr=$(codesign -d -r- "$1" 2>&1)
    echo "$dr" | grep -q 'designated =>' || { echo "$1 has no designated requirement" >&2; exit 1; }
    echo "$dr" | grep -q 'cdhash' && { echo "$1 has an unstable ad-hoc requirement" >&2; exit 1; }
  else
    codesign -dv "$1" 2>&1 | grep -q 'TeamIdentifier=2JNSQVN3N8' || { echo "$1 isn't signed with the Developer ID" >&2; exit 1; }
  fi
  return 0
}
# Ole: the app carries the bridge requirement, and installed copies accept it as an update (what Squirrel.Mac checks:
# the new app against the running copy's designated requirement)
verify_requirement() {
  [ "$MODE" = yogurt ] && return 0
  have=$(codesign -d -r- "$1" 2>&1 | sed -n 's/^designated => //p')
  want=$(csreq -r "=$REQ_BRIDGE" -t)
  [ "$have" = "$want" ] || { echo "$1 is not signed with the bridge designated requirement: $have" >&2; exit 1; }
  codesign --verify --deep --strict -R="$REQ_BRIDGE" "$1" || { echo "copies on 0.1.8-rc.3 or later would refuse $1" >&2; exit 1; }
  if [ "$MODE" = local ]; then
    codesign --verify --deep --strict -R="$REQ_LEGACY" "$1" || { echo "copies older than 0.1.8-rc.3 would refuse $1" >&2; exit 1; }
  fi
  return 0
}
# Main and helpers use one certificate, with hardened runtime and helper-specific entitlements.
for h in "$APP" "$APP"/Contents/Resources/bin/*; do
  verify_identity "$h"
  info=$(codesign -dv "$h" 2>&1)
  echo "$info" | grep -q "runtime" || { echo "$h has no hardened runtime" >&2; exit 1; }
done
verify_requirement "$APP"
# both speech programs are in, and the signed parakeet-server starts (hardened runtime, no entitlements)
for h in whisper-server parakeet-server; do [ -x "$APP/Contents/Resources/bin/$h" ] || { echo "$h is not in the app" >&2; exit 1; }; done
"$APP/Contents/Resources/bin/parakeet-server" --help >/dev/null 2>&1 || { echo "the packaged parakeet-server doesn't start" >&2; exit 1; }
# and it reads a clip on this Mac's graphics (Metal), as it will in meetings, when its model is here: the one this Mac's
# own Yogurt downloaded (only read), or YOGURT_PARAKEET_MODEL
PK_MODEL="${YOGURT_PARAKEET_MODEL:-$HOME/Library/Application Support/Yogurt/models/asr/ggml-parakeet-tdt-0.6b-v3-q8_0.bin}"
if [ -f "$PK_MODEL" ]; then
  node scripts/whisper-smoke.mjs --engine parakeet --bin "$APP/Contents/Resources/bin/parakeet-server" --model "$PK_MODEL" \
    --wav native/.whisper-build/samples/jfk.wav --expect country,ask --silence --runs 1 --label packaged-parakeet-metal \
    || { echo "the packaged parakeet-server doesn't transcribe on this Mac's graphics" >&2; exit 1; }
else
  echo "no Parakeet model on this Mac ($PK_MODEL): the packaged parakeet-server was started, not asked to transcribe"
fi
codesign -d --entitlements - "$APP/Contents/Resources/bin/yogurt-audio" 2>/dev/null | grep -q device.audio-input || { echo "yogurt-audio can't use the microphone" >&2; exit 1; }
if [ "${YOGURT_FUSES:-1}" != 0 ]; then
  pnpm exec electron-fuses read --app "$APP" | grep -q "RunAsNode is Disabled" || { echo "Electron's fuses aren't set" >&2; exit 1; }
fi
DMG=dist/Ole-mac-arm64.dmg
# electron-builder signed the disk image too (dmg.sign); signing it again here would change it after latest-mac.yml
verify_identity "$DMG"
if [ "$MODE" != yogurt ]; then
  # Ole ships its own builds: the feed must be Ole's own, never Yogurt's
  grep -q 'repo: ole$' "$APP/Contents/Resources/app-update.yml" && ! grep -qi 'frigade\|yogurt' "$APP/Contents/Resources/app-update.yml" || { echo 'The release feed must be solo-io/ole' >&2; exit 1; }
  [ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Contents/Info.plist")" = net.cjett.ole ] || exit 1

fi
if [ "${YOGURT_NOTARIZE:-1}" = 0 ]; then
  echo "Signed, not notarized: $(pwd)/$DMG"
  exit 0
fi
if [ "$MODE" = devid ]; then
  # electron-builder notarized and stapled the app before zipping it; the disk image is sent here, with the same key
  xcrun notarytool submit "$DMG" --key "$APPLE_API_KEY" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER" --wait
else
  xcrun notarytool submit "$DMG" --keychain-profile "$PROFILE" --wait
fi
xcrun stapler staple "$DMG"
xcrun stapler staple "$APP"
# stapling changed the disk image: its checksum in latest-mac.yml again
node scripts/refresh-latest.mjs dist/latest-mac.yml
spctl -a -t open --context context:primary-signature -vv "$DMG"
if [ "$MODE" = devid ]; then
  # Gatekeeper accepts the app as notarized Developer ID software, with the ticket stapled to it
  spctl -a -t exec -vv "$APP"
  xcrun stapler validate "$APP"
fi
echo "Ready to share: $(pwd)/$DMG"
