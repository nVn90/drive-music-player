# Ownify — One Account. Every Sound.

A pluggable backend that streams audio from Google Drive, OneDrive, or Mega
links (plus a best-effort fallback for direct file URLs), and a minimal
React player that works against any of them without knowing which is which.

## Run it

```bash
cd server
npm install
cp .env.example .env   # fill in credentials, see below
npm run dev
```

Then wire up the client (`client/src/Player.jsx`) into any React app pointed
at `http://localhost:4000/api`.

## What's real vs stubbed

- **Provider adapter pattern**: real. `providers/index.js` is the contract;
  each provider file implements `matches`, `listFiles`, `streamFile`. This
  is the part meant to last.
- **Streaming + Range proxy**: real, works today for Google Drive and
  generic direct links. Seeking will feel instant on both.
- Audio requests are served in 1 MiB byte ranges. The browser's native
  audio engine requests the next range as its buffer is consumed; exact
  client-side prefetch thresholds are controlled by the browser.
- Previously requested audio chunks are cached on the server under
  `AUDIO_CACHE_DIR` and automatically evicted after `AUDIO_CACHE_MAX_MB`.
- **In-memory store** (`db/memoryStore.js`): a stand-in for Postgres.
  Everything resets on server restart. Swap this one file for real DB calls
  once you're happy with the flow — no other file needs to change.
- **Google Drive OAuth**: private folders now show a "Sign in with Google"
  button. The server keeps the OAuth state and refresh token in short-lived
  memory sessions, then retries the original folder after consent.
- **OneDrive**: needs an Azure AD app registration with `Files.Read.All`
  application permission, admin-consented. Only works for links shared as
  "Anyone with the link" — private files need real per-user OAuth, not
  built here.
- **Mega**: works out of the box for public share links, no app
  registration needed. Seeking is approximate on long files (see comment
  in `megaProvider.js`) because Mega streams are decrypted client-side.
- **Generic link provider**: intentionally minimal. One link = one song,
  no folder browsing, fails clearly if the URL doesn't point straight at
  an audio file. This is the honest limit of "any possible link" — most
  services need their own integration to browse folders at all.

## Required environment variables (server/.env)

```
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_REDIRECT_URI=
MS_TENANT_ID=
MS_CLIENT_ID=
MS_CLIENT_SECRET=
PORT=4000
CLIENT_URL=http://localhost:5173
```

## Google sign-in setup

1. In Google Cloud Console, enable **Google Drive API** and configure the OAuth consent screen.
2. Create an OAuth 2.0 Client ID with application type **Web application**.
3. Add `http://localhost:4000/api/auth/google/callback` to its authorized redirect URIs.
4. Copy the client ID and secret into `server/.env`, then start both the server and client.
5. Paste a private Drive folder link. When the player reports that the folder is private, click **Sign in with Google**, approve read-only Drive access, and the player will reconnect automatically.

For a deployed app, set `GOOGLE_REDIRECT_URI` to the deployed server callback URL,
add that exact URL in Google Cloud Console, and set `CLIENT_URL` to the deployed client URL.

## Suggested next steps, in order

1. Wire real Google OAuth (login → refresh token → Picker), since it's the
   most common case and already has working streaming.
2. Swap `memoryStore.js` for Postgres.
3. Add ID3 tag extraction (`music-metadata`, already in package.json but
   not called yet) so the flat list can optionally group by artist/album.
4. Decide if OneDrive/Mega are worth the added support burden before
   building their UI — each is a real maintenance surface, not just code
   once.
