# Ownify Development Roadmap

## Phase 1: Existing Application Assessment (Completed)
- Audited full monorepo (`client/`, `server/`, CI, Docker, Caddy).
- Documented existing providers, PWA offline shell, local IndexedDB/FSA architecture, security gaps, and technical debt.
- Created full documentation set in `docs/`.

## Phase 2: Ownify Identity, Security Core & Unified Library (Completed)
- Implemented `server/src/security/crypto.ts` (`scrypt`, AES-256-GCM, CSPRNG tokens, HMAC-SHA256 playback tokens).
- Implemented `server/src/middleware/auth.ts` (bearer auth, device auth, sliding-window rate limiter).
- Implemented `server/src/db/ownifyStore.ts` (Users, Devices, StorageConnections, MusicSources, UnifiedTracks, SourceFileRefs, Playlists, Favourites, PlaybackHistory, UserPreferences, SyncState, PlaybackSessions, duplicate detection, LWW incremental sync, optional atomic JSON persistence).
- Added API routes:
  - `/api/auth/register`, `/api/auth/login`, `/api/auth/logout`, `/api/auth/me`
  - `/api/devices`, `/api/devices/register`, `/api/devices/:id`, `/api/devices/:id/status`, `/api/devices/:id/revoke`
  - `/api/library/tracks`, `/api/library/search`, `/api/library/tracks/:id`, `/api/library/sources`, `/api/library/sources/:id/{connect,disconnect,scan}`
  - `/api/playback/:trackId/resolve`, `/api/playback/sessions/:sessionId`
  - `/api/playlists`, `/api/playlists/:id`, `/api/favourites`
  - `/api/sync`

## Phase 3: Cloud Integration & Provider Abstraction (Completed)
- Added `server/src/providers/contract.ts` wrapping existing providers with unified `MusicSource` & `AvailabilityStatus`.
- Added OAuth **PKCE (`S256`)**, configurable `GOOGLE_DRIVE_SCOPE` (`drive.file` vs `drive.readonly`), and encrypted `StorageConnection` storage on `/api/auth/google/*`.
- Preserved all existing `/api/sources/*` routes, public Drive folders, direct links, and `drive://all` scanning.
- Added `POST /api/sources/:id/scan` alias without duplicating resync logic.

## Phase 4: Desktop Agent Foundation (Completed Foundation)
- Built `desktop-agent/indexer.mjs` (zero-dependency approved-folder indexer, SHA-256 fingerprint option, realpath-safe range reader).
- Scaffolded `desktop-agent/src-tauri/` (`Cargo.toml`, `tauri.conf.json`, `src/main.rs`) for native Tauri 2 + Rust builds.
- Documented protocol in `desktop-agent/agent-protocol.md` and `desktop-agent/README.md`.

## Phase 5: Remote Streaming Control Plane (Completed Control Plane)
- Implemented `server/src/realtime/iceConfig.ts` (STUN/TURN + time-limited coturn HMAC credentials).
- Implemented `server/src/realtime/signalingHub.ts` (zero-dependency RFC 6455 WebSocket upgrade handler for `/ws/device` and `/ws/signaling`).
- Wired live device presence and session-scoped WebRTC signaling into `server/src/server.ts`.

## Phase 6: Client Unified UI, Polish & Tests (Completed)
- Updated product tagline to **One Account. Every Sound.** across HTML, manifest, README, and UI.
- Added `client/src/providers/musicSource.ts` and `client/src/services/ownifyApi.ts`.
- Added `client/src/components/OwnifyEcosystemDrawer.tsx` (Account, Devices, Connected Sources, Sync, Remote Streaming/ICE status, Settings) using existing dark/lime design tokens.
- Added navigation items (`Local Music`, `Google Drive`, `Recently Played`, `Devices`, `Connected Sources`, `Settings`) to `client/src/Player.tsx` without disturbing existing playback or PWA workflows.
- Added comprehensive `node:test` suite covering auth, crypto, isolation, unified library, deduplication, Drive PKCE/mocking, devices, sync, playback sessions, and desktop agent sandboxing.

## Next Milestones (Production Scale-Out)
1. **PostgreSQL adapter**: Implement `ownifyStore` interface against Postgres + migrations for multi-instance scaling.
2. **Compile & ship native Tauri Desktop Agent**: Build binaries on machines with Rust/Cargo, add OS keychain storage, tray UI, file watcher (`notify`), and `webrtc-rs` audio channel.
3. **Google Picker UI (`drive.file`)**: Add optional picker flow alongside full-Drive scan to avoid restricted-scope verification for public launches.
4. **Live coturn deployment & browser MSE player adapter**: Deploy TURN relay and run end-to-end cross-NAT streaming tests between desktop agent and mobile Safari/Chrome PWA.
5. **Decompose `Player.tsx`**: Incrementally split the monolithic 7,800-line component into smaller hooks/views while preserving UX parity.
