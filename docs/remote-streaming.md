# Remote Streaming (WebRTC & Signaling)

Ownify delivers remote local music (stored on another device running the Ownify Desktop Agent) using **WebRTC** with **STUN** for NAT traversal and **TURN** relay fallback when direct peer-to-peer connectivity fails.

Audio may transit temporarily through a TURN relay, **never stored permanently on Ownify servers**.

## Architecture

```mermaid
sequenceDiagram
  participant Listener as Listener Device (PWA)
  participant API as Ownify Control Plane
  participant Sig as WS Signaling Hub (/ws/signaling)
  participant Agent as Source Desktop Agent (/ws/device)

  Agent->>Sig: Connect WSS /ws/device (device token)
  Sig-->>Agent: Registered online + heartbeat loop
  Listener->>API: POST /api/playback/:trackId/resolve
  API->>API: Verify ownership & source device online
  API-->>Listener: { sessionId, playbackToken, iceServers, transport: "webrtc" }
  Listener->>Sig: Connect WSS /ws/signaling (sessionId, playbackToken)
  Sig->>Agent: playback_request { sessionId, fileId, expiresAt }
  Agent->>Sig: sdp_offer / ice_candidate
  Sig->>Listener: Forward sdp_offer / ice_candidate
  Listener->>Sig: sdp_answer / ice_candidate
  Sig->>Agent: Forward sdp_answer / ice_candidate
  Agent-->>Listener: Direct P2P or TURN-relayed audio chunks (backpressured)
```

## Implemented Control Plane Components

- **`server/src/realtime/iceConfig.ts`**: Builds WebRTC `iceServers` configuration from environment variables, including time-limited HMAC-SHA1 TURN REST credentials (`use-auth-secret` format compatible with **coturn**).
- **`server/src/realtime/signalingHub.ts`**: Zero-dependency RFC 6455 WebSocket upgrade handler attached to the existing Express HTTP server:
  - `/ws/device`: Authenticated desktop agent connection tracking live presence, heartbeats, and `playback_request` dispatch.
  - `/ws/signaling`: Authenticated WebRTC signaling relay strictly scoped to a valid, unexpired `playbackSessionId` owned by the same user.
- **`server/src/routes/playback.ts`**: Issues short-lived signed playback session tokens (`POST /api/playback/:trackId/resolve`, default TTL 15 minutes) and supports session inspection/termination (`GET/DELETE /api/playback/sessions/:sessionId`).

## Media Delivery Strategy & Backpressure

Because browser `<audio>` elements cannot consume arbitrary custom data streams directly without buffering:

- **Progressive formats (MP3, AAC, OGG, Opus, FLAC)**: Desktop Agent streams framed 64 KiB binary chunks over an ordered WebRTC `RTCDataChannel` using `bufferedAmountLowThreshold` for backpressure. The client feeds chunks into `MediaSource` (MSE) where supported, or builds a temporary in-memory `Blob` URL for short tracks / fallback decoding.
- **Range seeking**: Client sends `{ type: "range_request", start, end }` over the control data channel; the agent opens a fresh bounded read stream from the approved file.

> **Honest status**: Control-plane signaling, presence tracking, playback authorization tokens, and ICE/TURN configuration are implemented and unit-tested. Live browser-to-desktop P2P streaming requires deploying a **coturn** server and running the compiled Desktop Agent (Tauri + Rust or Node agent adapter) on the source computer.

## Deployment Configuration (STUN / TURN)

```env
# Comma-separated STUN servers
STUN_URLS=stun:stun.l.google.com:19302

# Optional TURN relay servers (strongly recommended for symmetric NAT / mobile networks)
TURN_URLS=turn:turn.your-domain.com:3478?transport=udp,turns:turn.your-domain.com:5349?transport=tcp

# Option A: Time-limited coturn REST secret (recommended)
TURN_STATIC_AUTH_SECRET=replace-with-strong-random-secret
TURN_CREDENTIAL_TTL_SECONDS=3600

# Option B: Static TURN credentials (development only)
# TURN_USERNAME=
# TURN_CREDENTIAL=
```

### Example coturn settings

```conf
listening-port=3478
tls-listening-port=5349
use-auth-secret
static-auth-secret=replace-with-strong-random-secret
realm=turn.your-domain.com
no-multicast-peers
no-loopback-peers
```

## Security Controls

- All WebSocket endpoints enforce `wss://` in production behind the TLS reverse proxy (Caddy/Nginx).
- Unauthenticated upgrades or upgrades with revoked/expired tokens are rejected immediately with HTTP `401`.
- Signaling messages are relayed strictly between the listener session and the authorized target device for the matching `playbackSessionId`.
- Relay servers never log or persist audio payloads.
