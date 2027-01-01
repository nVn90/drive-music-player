# Ownify Desktop Agent

The Ownify Desktop Agent is an **optional** companion application that lets a user's home computer safely share explicitly approved local music folders with their other Ownify devices when the computer is online.

> **Important boundary**: A browser/PWA cannot run a persistent background filesystem service or reliably expose arbitrary local files to remote devices. Existing browser-based local playback remains fully supported without installing the Desktop Agent.

## Recommended Stack

- **Tauri 2 + Rust** (`desktop-agent/src-tauri/`): Lightweight native binary, OS keychain credential storage, tray presence, background filesystem watcher (`notify` crate), and WebRTC (`webrtc-rs`).
- **Node 22+ Reference Core** (`desktop-agent/indexer.mjs`): Zero-dependency runnable indexer and range-safe file reader implementing the exact same folder sandboxing, path-traversal protection, optional SHA-256 fingerprinting, and metadata protocol. It is directly tested by `server/test/`.

> **Build status note**: The current development machine does not have `rustc`/`cargo` installed, so `desktop-agent/src-tauri/` is provided as a documented scaffold ready to compile once the Rust toolchain is installed (`cargo build` / `cargo tauri build`). The Node reference core (`desktop-agent/indexer.mjs`) is runnable and tested today.

## Lifecycle

1. User installs Ownify Desktop and signs into their Ownify account.
2. Agent registers itself via `POST /api/devices/register` (`kind: "desktop-agent"`) and stores the device-specific credential in the OS keychain (never a Google OAuth token).
3. User explicitly selects one or more music folders.
4. Agent indexes supported audio files (`audioFormats` allowlist) and syncs **metadata + opaque file IDs** only — never absolute filesystem paths and never audio bytes.
5. Agent maintains a persistent authenticated WebSocket to `/ws/device` sending heartbeats so Ownify tracks real-time `online`/`offline` presence.
6. When another device requests playback of a track owned by this computer:
   - Ownify verifies both devices belong to the same user and issues a short-lived playback session (`POST /api/playback/:trackId/resolve`).
   - Both sides exchange WebRTC SDP/ICE messages over `/ws/signaling` bound strictly to that `playbackSessionId`.
   - Agent validates the opaque `fileId` against its approved-folder index (rejecting any path traversal or unapproved path).
   - Audio bytes stream directly to the requesting device (or temporarily through a TURN relay).

## Security Guarantees

- **Explicit allowlist**: Only files inside user-approved directories can be indexed or read.
- **Canonical path containment**: Every resolved read checks `realpath` containment inside the approved root (`..`, symlinks escaping root, and absolute overrides are rejected).
- **No public filesystem endpoints**: The agent makes outbound TLS/WSS connections only — no inbound open ports required on the user's router.
- **Revocable device identity**: Revoking a device via `POST /api/devices/:id/revoke` immediately invalidates its token and closes active `/ws/device` and `/ws/signaling` sockets.
- **Zero credential leakage**: Google OAuth tokens and arbitrary OS permissions are never transmitted to or from the agent.

## Reconnection & Watcher Strategy

- Exponential backoff reconnect (`1s → 2s → 4s → ... → 30s` with jitter) after network interruptions.
- Incremental rescan on folder-change events sending only added/modified/removed metadata deltas.
- Graceful shutdown notifies `/ws/device` so remote clients immediately reflect `offline` status.
