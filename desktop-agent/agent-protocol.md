# Ownify Desktop Agent Wire Protocol (v1)

## 1. Registration (HTTPS)

`POST /api/devices/register` (authenticated with user Ownify bearer token):

```json
{
  "name": "Home Studio PC",
  "platform": "windows",
  "kind": "desktop-agent",
  "capabilities": ["webrtc-datachannel", "range-read", "sha256-fingerprint"]
}
```

Response (`201 Created`):

```json
{
  "device": { "id": "dev_...", "status": "online", "kind": "desktop-agent" },
  "deviceToken": "<store-in-os-keychain>"
}
```

## 2. Presence & Control Channel (WSS `/ws/device`)

Connect with header `X-Ownify-Device-Token: <deviceToken>`.

### Server → Agent messages

- `{ "type": "connected", "deviceId": "dev_...", "ts": 123456 }`
- `{ "type": "heartbeat_ack", "ts": 123456 }`
- `{ "type": "playback_request", "sessionId": "pbs_...", "fileId": "<opaque-id>", "expiresAt": 123456 }`
- `{ "type": "sdp_offer" | "sdp_answer" | "ice_candidate", "sessionId": "pbs_...", "payload": { ... } }`

### Agent → Server messages

- `{ "type": "heartbeat" }` (every 25 seconds)
- `{ "type": "sdp_offer" | "sdp_answer" | "ice_candidate", "sessionId": "pbs_...", "payload": { ... } }`

## 3. Metadata Indexing (HTTPS)

`POST /api/library/sources/:sourceId/scan` with `tracks: [{ externalFileId, name, size, mimeType, folderPath, fingerprint, lastModified }]`.

Never send raw absolute paths (e.g. `C:\Users\...` or `/home/...`) or audio file bytes.

## 4. WebRTC DataChannel Media Framing

- Control messages (JSON):
  - Listener → Agent: `{ "type": "range_request", "start": 0, "end": 65535 }`
  - Agent → Listener: `{ "type": "range_meta", "start": 0, "end": 65535, "totalSize": 1234567, "mimeType": "audio/flac" }`
- Binary chunks: ordered 64 KiB `ArrayBuffer` slices honoring `bufferedAmountLowThreshold` backpressure.
