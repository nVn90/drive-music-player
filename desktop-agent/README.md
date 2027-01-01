# Ownify Desktop Agent (Optional)

Companion app that securely connects approved local music folders on a desktop computer to your Ownify account for remote streaming when this computer is online.

## Status

- **`indexer.mjs`**: Working, zero-dependency Node 22+ reference core implementing approved-folder sandboxing, canonical `realpath` path-traversal protection, audio format filtering, optional SHA-256 fingerprinting, and bounded byte-range reads. Covered by automated tests in `server/test/`.
- **`src-tauri/`**: Tauri 2 + Rust native application scaffold (`Cargo.toml`, `tauri.conf.json`, `src/main.rs`). Requires installing Rust/Cargo (`https://rustup.rs`) and Tauri CLI to compile native binaries.

## Why Separate From the PWA?

Browsers and PWAs cannot run persistent background filesystem services or accept arbitrary remote connections to local files. Installing the Desktop Agent is completely optional — browser-based local playback and cloud streaming work without it.

## Build (Tauri + Rust, once Rust toolchain is installed)

```bash
cd desktop-agent/src-tauri
cargo check
cargo tauri build
```

## Security Model

- Outbound TLS/WSS only (`/ws/device` + `/ws/signaling`) — no open router ports.
- Only explicitly approved folders are indexed and readable.
- Canonical `realpath` containment rejects `..`, absolute path overrides, and symlinks escaping approved roots.
- Emits opaque `externalFileId`s — raw filesystem paths are never sent to Ownify servers or remote listeners.
- Device credentials are revocable from any signed-in Ownify device.
