# Deploying Ownify `coturn` TURN/STUN Relay on Hostinger VPS

This enables direct WebRTC P2P streaming between your Ownify Desktop app and mobile/web devices, with automatic TURN relay fallback behind strict NATs or cellular networks.

## 1. Open Required Firewall Ports on VPS
- `3478/tcp` + `3478/udp` (STUN/TURN)
- `49152-49200/udp` (TURN relay media range)

## 2. Generate a Shared Secret & Start `coturn`
```bash
mkdir -p /opt/coturn
# Copy docker-compose.yml and turnserver.conf from deploy/coturn/
export TURN_STATIC_AUTH_SECRET="$(openssl rand -hex 32)"
export TURN_EXTERNAL_IP="88.222.241.72"
export TURN_REALM="turn.scorpionshadow.io"
docker compose -f /opt/coturn/docker-compose.yml up -d
```

## 3. Add Matching Env Vars to `drive-music-player`
```env
STUN_URLS=stun:88.222.241.72:3478,stun:stun.l.google.com:19302
TURN_URLS=turn:88.222.241.72:3478?transport=udp,turn:88.222.241.72:3478?transport=tcp
TURN_STATIC_AUTH_SECRET=<same-secret-as-above>
TURN_CREDENTIAL_TTL_SECONDS=3600
```

Restart `drive-music-player` — `POST /api/playback/:trackId/resolve` will automatically switch to `transport: "webrtc"` with time-limited HMAC-SHA1 TURN credentials (`hasTurnRelay: true`), while keeping the ephemeral HTTP pass-through relay as an automatic fallback!
