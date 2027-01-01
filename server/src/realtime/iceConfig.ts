import crypto from 'node:crypto';

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

function splitUrls(raw?: string): string[] {
  return (raw ?? '')
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);
}

/**
 * Builds WebRTC ICE server configuration from environment variables.
 * Supports:
 *  - Public/self-hosted STUN servers (STUN_URLS)
 *  - Optional TURN relay servers (TURN_URLS)
 *  - Time-limited coturn REST credentials via TURN_STATIC_AUTH_SECRET (preferred)
 *  - Static TURN_USERNAME / TURN_CREDENTIAL fallback for local dev
 */
export function buildIceServers(userId?: string): {
  iceServers: IceServerConfig[];
  hasTurnRelay: boolean;
  ttlSeconds?: number;
} {
  const stunUrls = splitUrls(process.env.STUN_URLS);
  const effectiveStun = stunUrls.length > 0 ? stunUrls : ['stun:stun.l.google.com:19302'];
  const turnUrls = splitUrls(process.env.TURN_URLS);

  const iceServers: IceServerConfig[] = [{ urls: effectiveStun }];
  let hasTurnRelay = false;
  let ttlSeconds: number | undefined;

  if (turnUrls.length > 0) {
    const sharedSecret = process.env.TURN_STATIC_AUTH_SECRET?.trim();
    if (sharedSecret) {
      ttlSeconds = Math.max(60, Math.min(86400, Number(process.env.TURN_CREDENTIAL_TTL_SECONDS ?? 3600)));
      const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
      const username = `${expiry}:${userId ?? 'ownify'}`;
      const credential = crypto.createHmac('sha1', sharedSecret).update(username, 'utf8').digest('base64');
      iceServers.push({ urls: turnUrls, username, credential });
      hasTurnRelay = true;
    } else if (process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
      iceServers.push({
        urls: turnUrls,
        username: process.env.TURN_USERNAME,
        credential: process.env.TURN_CREDENTIAL,
      });
      hasTurnRelay = true;
    }
  }

  return { iceServers, hasTurnRelay, ttlSeconds };
}
