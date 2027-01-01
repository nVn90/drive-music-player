# Google Drive Integration

Google Drive is a **connected storage provider**, not the identity that owns the Ownify account. Users can sign into Ownify independently and connect or disconnect Google Drive at any time.

## Capabilities Preserved

- Public folder links ("Anyone with the link") via `GOOGLE_API_KEY` (no user login needed).
- Private folders and full-Drive audio scanning (`drive://all`) via Google OAuth 2.0.
- Legacy `resourcekey` header forwarding (`X-Goog-Drive-Resource-Keys`) for older shared links.
- Bounded HTTP `Range` streaming (1 MiB chunks) for instant seeking without downloading full files.
- On-demand ID3 tag and album art extraction from the first 500 KB.
- OAuth token revocation directly with Google (`POST /api/auth/google/revoke`).

## OAuth 2.0 + PKCE Security Improvements

`server/src/routes/auth.ts` now supports:

1. **PKCE (`S256`)**: Every `/api/auth/google/start` request generates a cryptographically random `code_verifier` and sends `code_challenge` (`SHA-256`, `base64url`) to Google, passing `code_verifier` during `/api/auth/google/callback` token exchange.
2. **Encrypted token storage**: When an authenticated Ownify user starts Google OAuth, the returned `refresh_token` is encrypted with AES-256-GCM (`server/src/security/crypto.ts`) and persisted as a `StorageConnection` in `ownifyStore` — never logged and never required to live in browser `localStorage`.
3. **Configurable least-privilege scope**: Controlled by `GOOGLE_DRIVE_SCOPE`:
   - `https://www.googleapis.com/auth/drive.file` — **Recommended** for user-selected files via Google Picker (non-sensitive scope; avoids restricted-scope Google verification).
   - `https://www.googleapis.com/auth/drive.readonly` — Default for backward compatibility when full-Drive scanning (`drive://all`) and arbitrary folder-link browsing are used. Note: `drive.readonly` is a **restricted scope** in Google Cloud verification and requires annual security assessment for public production apps beyond 100 test users.
4. **Clean revocation**: Revoking a Drive connection calls Google's revoke endpoint, clears cached source/track memory entries, and removes encrypted credentials from the user's `StorageConnection`.

## Environment Variables

```env
GOOGLE_API_KEY=            # For public "Anyone with the link" folders
GOOGLE_CLIENT_ID=          # OAuth 2.0 Web Client ID
GOOGLE_CLIENT_SECRET=      # OAuth 2.0 Web Client Secret
GOOGLE_REDIRECT_URI=       # e.g. https://your-domain/api/auth/google/callback
GOOGLE_DRIVE_SCOPE=        # Optional: drive.file (recommended) or drive.readonly (default)
CLIENT_URL=                # e.g. https://your-domain
```

## Google Cloud Console Setup

1. Enable **Google Drive API**.
2. Configure OAuth consent screen and add test users (or complete verification for public use).
3. Create an OAuth 2.0 Client ID (type: **Web application**).
4. Add `GOOGLE_REDIRECT_URI` to authorized redirect URIs.
5. For `GOOGLE_API_KEY`, restrict by API ("Google Drive API") and do **not** use HTTP referrer restrictions because requests are made server-to-server.

## Token Handling Rules

- Never log `access_token`, `refresh_token`, or `code_verifier`.
- Never place tokens in query strings or playback URLs.
- Existing `cloudsound.refresh-token` client flow remains supported only for legacy unauthenticated sessions until users migrate to an Ownify account.

## Error Handling

- Missing/invalid API key, disabled Drive API, and referrer-restricted key errors are translated into actionable messages by `classifyDriveError` / `friendlyConfigError`.
- `403` / `404` on private folders raise `NeedsAuthError` (`401` + `code: NEEDS_AUTH`), prompting the user to connect Google Drive.
- Automated-traffic `403` responses return a clear OAuth guidance message rather than raw HTML.
