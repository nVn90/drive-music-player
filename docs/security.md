# Ownify Security Model

## Core Principles

1. **Zero music hosting**: Ownify servers never permanently store user audio files (`ENABLE_SERVER_AUDIO_CACHE=false` by default).
2. **Independent identity**: Ownify accounts are separate from Google Drive OAuth. Revoking Google Drive never deletes a user's Ownify account or playlists.
3. **Least privilege & strict isolation**: Every user resource (devices, sources, connections, tracks, playlists, favourites, sync state, playback sessions) is strictly scoped by `userId`. Cross-user access returns `403`/`404`.
4. **Defense in depth**: Short-lived signed playback tokens, device-specific credentials, encrypted secrets at rest, rate limiting, and explicit local folder containment.

## Authentication & Cryptography (`server/src/security/crypto.ts`)

| Mechanism | Implementation |
| --- | --- |
| Password hashing | `crypto.scrypt` (random 16-byte salt, 64-byte key) + `crypto.timingSafeEqual` verification |
| Session & device tokens | 32-byte CSPRNG opaque tokens; stored as SHA-256 hashes server-side (plaintext never persisted) |
| Playback authorization tokens | Short-lived HMAC-SHA256 signed JWT-like payload (`sub`, `sid`, `tid`, `exp`), verified in constant time |
| Credential encryption at rest | **AES-256-GCM** with random 12-byte IV and 16-byte auth tag (`OWNIFY_ENCRYPTION_KEY`, derived via SHA-256 if passphrase provided) |
| Google OAuth | `state` CSRF token + **PKCE (`S256`)** code verifier/challenge |
| Rate limiting | Sliding-window per-IP limiter on auth and sensitive endpoints (`server/src/middleware/auth.ts`) |

> **Production requirement**: Set strong, persistent values for `OWNIFY_TOKEN_SECRET` and `OWNIFY_ENCRYPTION_KEY` in production environment variables. Rotating `OWNIFY_ENCRYPTION_KEY` invalidates stored encrypted OAuth tokens (users will be prompted to reconnect).

## Authorization Rules

- `/api/auth/me`, `/api/devices/*`, `/api/library/*`, `/api/playback/*`, `/api/playlists/*`, `/api/favourites`, `/api/sync`: require valid Ownify session token (`Authorization: Bearer <token>`).
- `/ws/device`: requires valid, unrevoked device token (`kind: desktop-agent`).
- `/ws/signaling`: requires valid short-lived playback token bound to an active, unexpired `PlaybackSession`.
- `/api/sources/*`: preserved for backward compatibility with existing unauthenticated/legacy client sessions; when an Ownify `Authorization` header is supplied, ownership is enforced and encrypted server-side tokens are used.

## Local Filesystem & Remote Access Safety

- **Browser/PWA**: Relies strictly on user-initiated File System Access API picker or `<input type="file">`. Never bypasses browser sandbox restrictions.
- **Server local provider** (`server/src/providers/localProvider.ts`): Enforces `path.relative` containment so `../` cannot escape the configured folder root.
- **Desktop Agent** (`desktop-agent/indexer.mjs`): Only indexes and serves files inside explicitly approved root folders, checking `fs.realpath` containment before every read and exposing only opaque IDs (never raw OS paths).

## Logging & Secret Hygiene

- Never log `Authorization` headers, cookies, OAuth `access_token`/`refresh_token`, PKCE `code_verifier`, or raw encryption keys.
- Production reverse proxy (Caddy/Nginx) terminates TLS (`https://` / `wss://`).
- `helmet()` enforces strict Content-Security-Policy, HSTS, and `X-Content-Type-Options: nosniff`.
- Request input validation rejects malformed emails, short passwords (< 8 chars), oversized payloads, and invalid state transitions.

## Known Limitations & Production Checklist

- **Database**: `ownifyStore.ts` supports atomic JSON-file persistence (`OWNIFY_DATA_DIR`) for single-node deployments with zero native dependencies. Migrate to **PostgreSQL** before horizontal multi-node scaling.
- **Distributed rate limiting**: Current sliding-window limiter is in-memory; put Redis or reverse-proxy rate limiting (Caddy/Nginx/Cloudflare) in front of multi-instance deployments.
- **Google verification**: Full Drive scope (`drive.readonly`) is a Google restricted scope; prefer `drive.file` + Google Picker for public production launches.
- **Legacy localStorage token**: Existing unauthenticated legacy flow keeps `cloudsound.refresh-token` in `localStorage` for backward compatibility. Once a user signs into an Ownify account, Google tokens are stored encrypted on the server instead.
