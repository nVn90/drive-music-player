import crypto from 'node:crypto';

// Runtime-ephemeral fallbacks are generated once per process if env secrets
// aren't configured so dev/test runs work cleanly without hardcoded secrets.
// Production deployments MUST set OWNIFY_TOKEN_SECRET and OWNIFY_ENCRYPTION_KEY.
const EPHEMERAL_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
const EPHEMERAL_ENCRYPTION_SECRET = crypto.randomBytes(32).toString('hex');

function getTokenSecret(): string {
  return process.env.OWNIFY_TOKEN_SECRET?.trim() || EPHEMERAL_TOKEN_SECRET;
}

function getEncryptionKey(): Buffer {
  const raw = process.env.OWNIFY_ENCRYPTION_KEY?.trim() || EPHEMERAL_ENCRYPTION_SECRET;
  return crypto.createHash('sha256').update(raw, 'utf8').digest();
}

export function randomId(prefix?: string): string {
  const id = crypto.randomBytes(12).toString('hex');
  return prefix ? `${prefix}_${id}` : id;
}

export function generateOpaqueToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// ── Password hashing (scrypt) ────────────────────────────────────────────────

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const actualHex = crypto.scryptSync(password, salt, 64).toString('hex');
  return safeEqualHex(actualHex, expectedHex);
}

// ── Envelope encryption at rest (AES-256-GCM) ────────────────────────────────

export interface EncryptedBlob {
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  ciphertext: string;
}

export function encryptSecret(plaintext: string): EncryptedBlob {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: 'aes-256-gcm',
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ciphertext: encrypted.toString('base64url'),
  };
}

export function decryptSecret(blob: EncryptedBlob): string {
  if (blob.alg !== 'aes-256-gcm') {
    throw new Error(`Unsupported encryption algorithm: ${String(blob.alg)}`);
  }
  const key = getEncryptionKey();
  const iv = Buffer.from(blob.iv, 'base64url');
  const tag = Buffer.from(blob.tag, 'base64url');
  const ciphertext = Buffer.from(blob.ciphertext, 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

// ── Short-lived signed playback authorization tokens ─────────────────────────

export interface PlaybackTokenPayload {
  sub: string; // userId
  sid: string; // playbackSessionId
  tid: string; // unified trackId
  rid: string; // sourceFileRefId
  did?: string; // target deviceId (for remote desktop streaming)
  exp: number; // unix epoch ms
}

function signBase64(data: string): string {
  return crypto
    .createHmac('sha256', getTokenSecret())
    .update(data, 'utf8')
    .digest('base64url');
}

export function createPlaybackToken(payload: PlaybackTokenPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = signBase64(encoded);
  return `${encoded}.${sig}`;
}

export function verifyPlaybackToken(token: string): PlaybackTokenPayload | null {
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const encoded = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!encoded || !sig) return null;

  const expected = signBase64(encoded);
  if (!safeEqualHex(sig, expected)) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8')
    ) as PlaybackTokenPayload;
    if (
      !parsed ||
      typeof parsed.sub !== 'string' ||
      typeof parsed.sid !== 'string' ||
      typeof parsed.tid !== 'string' ||
      typeof parsed.rid !== 'string' ||
      typeof parsed.exp !== 'number'
    ) {
      return null;
    }
    if (Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

// ── OAuth 2.0 PKCE helpers ───────────────────────────────────────────────────

export function generatePkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier, 'utf8').digest('base64url');
  return { verifier, challenge };
}
