# Ownify Architecture

**Ownify — One Account. Every Sound.**  
*Your music stays where it belongs. Ownify brings it together.*

## Philosophy

Ownify is a **personal music streaming control plane**, not a music file hosting platform. Original audio files always remain in their original locations:

- **Same-device local folders** stay on the user's device (accessed via File System Access API or owned `ArrayBuffer` copies in IndexedDB for iOS PWA persistence).
- **Cloud files** (Google Drive, OneDrive, Mega, direct links) stay with their cloud provider and are streamed on demand via HTTP `Range` requests.
- **Remote desktop files** stay on the user's home computer and are served only when that device is online via the optional Ownify Desktop Agent over WebRTC (with TURN relay fallback when direct P2P fails).

Server disk caching is disabled by default (`ENABLE_SERVER_AUDIO_CACHE=false`).

## High-Level Layers

```mermaid
flowchart LR
  subgraph Client["Ownify Client (Web / PWA)"]
    UI["Player & Unified Library UI"]
    Prov["MusicSource Provider Layer"]
    Local["Local Engine (FSA + IndexedDB)"]
    Fallback["Audio Fallback (WAV/AIFF/ALAC/FFmpeg.wasm)"]
  end

  subgraph ControlPlane["Ownify Control Plane (Express + WS)"]
    Auth["Ownify Auth & Device Identity"]
    Lib["Unified Library & Sync API"]
    Play["Playback Session Resolver"]
    Sig["WebSocket Signaling Hub (/ws/device, /ws/signaling)"]
    Store["OwnifyStore (JSON-backed / Postgres-ready)"]
  end

  subgraph External["Original Storage Locations"]
    GDrive["Google Drive API"]
    Cloud["OneDrive / Mega / Direct URLs"]
    Agent["Ownify Desktop Agent (Optional, Tauri + Rust)"]
  end

  UI --> Prov
  Prov --> Local
  Prov --> Play
  Local --> Fallback
  UI --> Auth
  UI --> Lib
  Auth --> Store
  Lib --> Store
  Play --> GDrive
  Play --> Cloud
  Play --> Sig
  Agent <--> Sig
  Client -. "WebRTC Audio Stream (STUN/TURN)" .-> Agent
```

## Existing Project Baseline (Phase 1 Assessment)

| Layer | Technology | Notes |
| --- | --- | --- |
| Monorepo | npm workspaces (`client`, `server`) | Node 22 in CI & Docker (`node:22-alpine`) |
| Frontend | React 18, TypeScript, Vite 5, React Router 7 | Monolithic `client/src/Player.tsx`, `offlineLocalLibrary.ts`, `audioFallback.ts`, `ffmpegDecoder.ts`, `lastTrackCache.ts` |
| PWA | `manifest.webmanifest`, `sw.js` (`ownify-offline-v1`) | Offline app shell + local library playback |
| Backend | Express 4, TypeScript (`NodeNext` ESM) | Serves SPA from `server/public/` in production |
| Providers | `googleDriveProvider.ts`, `oneDriveProvider.ts`, `megaProvider.ts`, `localProvider.ts`, `genericLinkProvider.ts` | Common `matches`, `listFiles`, `streamFile` contract |
| Persistence | Legacy `memoryStore.ts` + new `ownifyStore.ts` | Atomic JSON persistence when `OWNIFY_DATA_DIR` is set; clean repository API for Postgres migration |
| Legacy Tech Debt | Unused `.js` duplicates in `server/src/`, `cloudsound.*` localStorage keys, `hymnora-last-track` IDB | Preserved for backward compatibility and zero data loss |

## Control Plane Data Model

Logical entities stored in `server/src/db/ownifyStore.ts`:

- **User**: Ownify account identity (`id`, `email`, `displayName`, `passwordHash` via `scrypt`, `preferences`, timestamps). Completely independent of Google OAuth.
- **Device**: Registered browser/mobile/desktop devices (`id`, `userId`, `name`, `platform`, `kind`, `tokenHash`, `capabilities`, `status`, `lastSeenAt`, `revokedAt`).
- **StorageConnection**: Connected external accounts (`google-drive`, `onedrive`, `mega`) with **AES-256-GCM encrypted credentials** (`encryptedCredential`), scope, account email, status, last sync timestamp.
- **MusicSource**: Logical library root tied to a user, provider, optional `connectionId`, optional `deviceId`, availability state, and `lastSyncedAt`.
- **UnifiedTrack**: Canonical track identity independent of storage location (`id`, normalized title/artist/album/duration/fingerprint, metadata, artwork ref).
- **SourceFileRef**: Physical binding from a `UnifiedTrack` to a specific `MusicSource` (`externalFileId`, `sourceDeviceId`, `folderPath`, `size`, `mimeType`, `lastModified`, `availability`). **One track can have multiple source references.**
- **Playlist / PlaylistTrack / Favourite / PlaybackHistory**: User-scoped synced entities with `updatedAt` and soft-delete tombstones (`deletedAt`) for incremental sync.
- **PlaybackSession**: Short-lived authorized playback grant (`id`, `userId`, `trackId`, `sourceRefId`, `tokenHash`, `transport`, `expiresAt`).
- **SyncState**: Monotonic per-user revision cursor for incremental pull/push sync.

## Availability States

Every track and source surfaces one of five explicit states:

- `available`: Immediately playable on this device or via connected cloud provider.
- `remote`: Stored on another registered device; playable when that device is online.
- `unavailable`: Original source cannot currently be accessed (offline device, revoked token, deleted file).
- `syncing`: Metadata discovery or indexing is in progress.
- `reconnecting`: Provider or device connection is being restored.

## Preservation & Compatibility

- All existing `/api/sources/*`, `/api/auth/google/*`, local FSA/IndexedDB playback, direct Drive links, and PWA offline shell continue working unchanged.
- Existing `cloudsound.*` `localStorage` keys and `cloudsound-offline` / `hymnora-last-track` IndexedDB databases are preserved so existing users never lose playlists, likes, or cached offline music.
- New Ownify ecosystem features are opt-in and modular (`server/src/security/`, `server/src/db/ownifyStore.ts`, `server/src/routes/ownifyAuth.ts`, `devices.ts`, `library.ts`, `playback.ts`, `playlists.ts`, `sync.ts`, `server/src/realtime/`, `client/src/providers/`, `client/src/services/`, `client/src/components/OwnifyEcosystemDrawer.tsx`).
