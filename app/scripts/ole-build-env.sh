#!/bin/sh
# Ole: the build's secrets, from the login keychain into the environment only (electron.vite.config.ts bakes them into
# the main process). Sourced by ole-release.sh before the build. Never echoed, never written to a file. A missing one
# gives one warning and the build goes on without it.
#   - the built-in Google Calendar OAuth client (#200): without it, Connect needs the person's own client;
#   - the PostHog project key for opt-in usage stats: without it, the build has no stats and never offers them.
OLE_GOOGLE_CLIENT_ID=$(security find-generic-password -s 'Ole Google OAuth' -a client_id -w 2>/dev/null || true)
OLE_GOOGLE_CLIENT_SECRET=$(security find-generic-password -s 'Ole Google OAuth' -a client_secret -w 2>/dev/null || true)
if [ -z "$OLE_GOOGLE_CLIENT_ID" ] || [ -z "$OLE_GOOGLE_CLIENT_SECRET" ]; then
  echo 'warning: no "Ole Google OAuth" client_id and client_secret in the login keychain; building without the built-in Google Calendar client (OLE.md, "Google Calendar")' >&2
  OLE_GOOGLE_CLIENT_ID=
  OLE_GOOGLE_CLIENT_SECRET=
fi
OLE_POSTHOG_KEY=$(security find-generic-password -s ole-posthog -a ole -w 2>/dev/null || true)
if [ -z "$OLE_POSTHOG_KEY" ]; then
  echo 'warning: no "ole-posthog" key in the login keychain; building without usage stats (OLE.md, "Usage stats")' >&2
  OLE_POSTHOG_KEY=
fi
# the host stays whatever the environment says; electron.vite.config.ts falls back to https://us.i.posthog.com
export OLE_GOOGLE_CLIENT_ID OLE_GOOGLE_CLIENT_SECRET OLE_POSTHOG_KEY
