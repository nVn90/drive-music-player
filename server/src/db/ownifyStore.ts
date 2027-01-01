import fs from 'node:fs';
import path from 'node:path';
import {
  decryptSecret,
  encryptSecret,
  generateOpaqueToken,
  hashPassword,
  hashToken,
  randomId,
  verifyPassword,
  type EncryptedBlob,
} from '../security/crypto.js';
import type { AvailabilityStatus } from '../providers/contract.js';

// ── Domain Entities (Postgres-ready relational shapes) ───────────────────────

export interface UserPreferences {
  defaultQuality?: 'lossless' | 'auto';
  preferLocalSource?: boolean;
  crossfadeSeconds?: number;
  [key: string]: unknown;
}

export interface User {
  id: string;
  email: string;
  displayName: string;
  passwordHash: string;
  preferences: UserPreferences;
  createdAt: number;
  updatedAt: number;
}

export type PublicUser = Omit<User, 'passwordHash'>;

export interface UserSession {
  id: string;
  userId: string;
  tokenHash: string;
  deviceId?: string;
  createdAt: number;
  expiresAt: number;
}

export type DeviceKind = 'web' | 'mobile-pwa' | 'desktop-agent';
export type DeviceStatus = 'online' | 'offline' | 'revoked';

export interface Device {
  id: string;
  userId: string;
  name: string;
  platform: string;
  kind: DeviceKind;
  tokenHash: string;
  capabilities: string[];
  status: DeviceStatus;
  lastSeenAt: number;
  createdAt: number;
  revokedAt?: number;
}

export type PublicDevice = Omit<Device, 'tokenHash'>;

export interface StorageConnection {
  id: string;
  userId: string;
  provider: string;
  accountEmail?: string;
  accountName?: string;
  scope?: string;
  encryptedCredential?: EncryptedBlob;
  status: 'connected' | 'reconnecting' | 'revoked' | 'error';
  lastSyncedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export type PublicStorageConnection = Omit<StorageConnection, 'encryptedCredential'>;

export interface MusicSourceRecord {
  id: string;
  userId: string;
  provider: string;
  label: string;
  connectionId?: string;
  deviceId?: string;
  rootRef?: string;
  legacySourceId?: string;
  availability: AvailabilityStatus;
  trackCount: number;
  lastSyncedAt?: number;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}

export interface UnifiedTrack {
  id: string;
  userId: string;
  title: string;
  artist?: string;
  album?: string;
  artworkRef?: string;
  duration?: number;
  format?: string;
  trackNumber?: number;
  fingerprint?: string;
  /** Soft identity key built from metadata (never raw filename alone). */
  softKey?: string;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}

export interface SourceFileRef {
  id: string;
  userId: string;
  trackId: string;
  sourceId: string;
  provider: string;
  externalFileId: string;
  sourceDeviceId?: string;
  fileName: string;
  folderPath?: string;
  size: number;
  mimeType: string;
  lastModified?: number;
  resourceKey?: string;
  availability: AvailabilityStatus;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}

export interface UnifiedTrackView extends UnifiedTrack {
  availability: AvailabilityStatus;
  sources: Array<{
    id: string;
    sourceId: string;
    provider: string;
    externalFileId: string;
    sourceDeviceId?: string;
    fileName: string;
    folderPath?: string;
    size: number;
    mimeType: string;
    lastModified?: number;
    availability: AvailabilityStatus;
  }>;
}

export interface PlaylistRecord {
  id: string;
  userId: string;
  name: string;
  trackIds: string[];
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}

export interface FavouriteRecord {
  userId: string;
  trackId: string;
  updatedAt: number;
  deletedAt?: number;
}

export interface PlaybackHistoryEntry {
  id: string;
  userId: string;
  trackId: string;
  sourceRefId?: string;
  deviceId?: string;
  playedAt: number;
  positionSeconds?: number;
}

export interface PlaybackSessionRecord {
  id: string;
  userId: string;
  trackId: string;
  sourceRefId: string;
  provider: string;
  targetDeviceId?: string;
  transport: 'local-direct' | 'http-range' | 'webrtc';
  tokenHash: string;
  createdAt: number;
  expiresAt: number;
  revokedAt?: number;
}

export interface SyncChange {
  id: string;
  revision: number;
  entity: 'track' | 'source' | 'playlist' | 'favourite' | 'history' | 'preferences' | 'device';
  entityId: string;
  operation: 'upsert' | 'delete';
  updatedAt: number;
}

export interface TrackIngestInput {
  externalFileId: string;
  name: string;
  size: number;
  mimeType: string;
  folderPath?: string;
  title?: string;
  artist?: string;
  album?: string;
  artworkRef?: string;
  duration?: number;
  format?: string;
  trackNumber?: number;
  fingerprint?: string;
  lastModified?: number;
  resourceKey?: string;
  sourceDeviceId?: string;
}

// ── Snapshot shape for optional atomic JSON persistence ──────────────────────

interface StoreSnapshot {
  version: 1;
  revisions: Array<[string, number]>;
  users: User[];
  sessions: UserSession[];
  devices: Device[];
  connections: StorageConnection[];
  sources: MusicSourceRecord[];
  tracks: UnifiedTrack[];
  sourceRefs: SourceFileRef[];
  playlists: PlaylistRecord[];
  favourites: FavouriteRecord[];
  history: PlaybackHistoryEntry[];
  syncLog: Array<[string, SyncChange[]]>;
  playbackSessions: PlaybackSessionRecord[];
}

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_HISTORY_PER_USER = 200;
const MAX_SYNC_LOG_PER_USER = 2000;

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function normalizeToken(value?: string): string {
  return (value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function stripExtension(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

function extractFormat(fileName: string, mimeType: string): string | undefined {
  const dot = fileName.lastIndexOf('.');
  if (dot >= 0 && dot < fileName.length - 1) {
    return fileName.slice(dot + 1).toLowerCase();
  }
  const slash = mimeType.indexOf('/');
  return slash >= 0 ? mimeType.slice(slash + 1).toLowerCase() : undefined;
}

/**
 * Computes a soft duplicate-detection identity key from metadata.
 * Deliberately returns undefined when artist + title aren't both present
 * so two different songs that happen to share a filename ("Track 01.mp3")
 * are NEVER falsely merged.
 */
function computeSoftKey(input: {
  title?: string;
  artist?: string;
  duration?: number;
  size?: number;
}): string | undefined {
  const normTitle = normalizeToken(input.title);
  const normArtist = normalizeToken(input.artist);
  if (!normTitle || !normArtist) return undefined;
  const durBucket =
    typeof input.duration === 'number' && Number.isFinite(input.duration) && input.duration > 0
      ? `d${Math.round(input.duration / 2)}`
      : input.size && input.size > 0
        ? `s${Math.round(input.size / 4096)}`
        : 'meta';
  return `${normArtist}|${normTitle}|${durBucket}`;
}

function pickBestAvailability(statuses: AvailabilityStatus[]): AvailabilityStatus {
  if (statuses.length === 0) return 'unavailable';
  if (statuses.includes('available')) return 'available';
  if (statuses.includes('remote')) return 'remote';
  if (statuses.includes('syncing')) return 'syncing';
  if (statuses.includes('reconnecting')) return 'reconnecting';
  return 'unavailable';
}

export class OwnifyStore {
  private readonly users = new Map<string, User>();
  private readonly usersByEmail = new Map<string, string>();
  private readonly sessions = new Map<string, UserSession>(); // tokenHash -> session
  private readonly devices = new Map<string, Device>();
  private readonly devicesByTokenHash = new Map<string, string>();
  private readonly connections = new Map<string, StorageConnection>();
  private readonly sources = new Map<string, MusicSourceRecord>();
  private readonly tracks = new Map<string, UnifiedTrack>();
  private readonly sourceRefs = new Map<string, SourceFileRef>();
  private readonly playlists = new Map<string, PlaylistRecord>();
  private readonly favourites = new Map<string, FavouriteRecord>(); // `${userId}:${trackId}`
  private readonly historyByUser = new Map<string, PlaybackHistoryEntry[]>();
  private readonly revisions = new Map<string, number>();
  private readonly syncLogByUser = new Map<string, SyncChange[]>();
  private readonly playbackSessions = new Map<string, PlaybackSessionRecord>();

  private persistPath: string | null = null;
  private persistTimer: NodeJS.Timeout | null = null;

  constructor(dataDir?: string) {
    if (dataDir) {
      this.enablePersistence(dataDir);
    }
  }

  enablePersistence(dataDir: string): void {
    fs.mkdirSync(dataDir, { recursive: true });
    this.persistPath = path.join(dataDir, 'ownify-store.json');
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = fs.readFileSync(this.persistPath, 'utf8');
      const snap = JSON.parse(raw) as Partial<StoreSnapshot>;
      if (snap.version !== 1) return;

      for (const [uid, rev] of snap.revisions ?? []) this.revisions.set(uid, rev);
      for (const u of snap.users ?? []) {
        this.users.set(u.id, u);
        this.usersByEmail.set(normalizeEmail(u.email), u.id);
      }
      for (const s of snap.sessions ?? []) {
        if (s.expiresAt > Date.now()) this.sessions.set(s.tokenHash, s);
      }
      for (const d of snap.devices ?? []) {
        this.devices.set(d.id, d);
        if (!d.revokedAt) this.devicesByTokenHash.set(d.tokenHash, d.id);
      }
      for (const c of snap.connections ?? []) this.connections.set(c.id, c);
      for (const src of snap.sources ?? []) this.sources.set(src.id, src);
      for (const t of snap.tracks ?? []) this.tracks.set(t.id, t);
      for (const r of snap.sourceRefs ?? []) this.sourceRefs.set(r.id, r);
      for (const p of snap.playlists ?? []) this.playlists.set(p.id, p);
      for (const f of snap.favourites ?? []) {
        this.favourites.set(`${f.userId}:${f.trackId}`, f);
      }
      for (const h of snap.history ?? []) {
        const list = this.historyByUser.get(h.userId) ?? [];
        list.push(h);
        this.historyByUser.set(h.userId, list);
      }
      for (const [uid, log] of snap.syncLog ?? []) {
        this.syncLogByUser.set(uid, log);
      }
      for (const ps of snap.playbackSessions ?? []) {
        if (ps.expiresAt > Date.now() && !ps.revokedAt) {
          this.playbackSessions.set(ps.id, ps);
        }
      }
    } catch (err) {
      console.warn('OwnifyStore failed to load persisted state:', (err as Error).message);
    }
  }

  private schedulePersist(): void {
    if (!this.persistPath || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.flushToDisk();
    }, 50);
    this.persistTimer.unref();
  }

  flushToDisk(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (!this.persistPath) return;
    try {
      const history: PlaybackHistoryEntry[] = [];
      for (const list of this.historyByUser.values()) history.push(...list);

      const snapshot: StoreSnapshot = {
        version: 1,
        revisions: Array.from(this.revisions.entries()),
        users: Array.from(this.users.values()),
        sessions: Array.from(this.sessions.values()).filter((s) => s.expiresAt > Date.now()),
        devices: Array.from(this.devices.values()),
        connections: Array.from(this.connections.values()),
        sources: Array.from(this.sources.values()),
        tracks: Array.from(this.tracks.values()),
        sourceRefs: Array.from(this.sourceRefs.values()),
        playlists: Array.from(this.playlists.values()),
        favourites: Array.from(this.favourites.values()),
        history,
        syncLog: Array.from(this.syncLogByUser.entries()),
        playbackSessions: Array.from(this.playbackSessions.values()).filter(
          (ps) => ps.expiresAt > Date.now() && !ps.revokedAt
        ),
      };

      const tmpPath = `${this.persistPath}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(snapshot), 'utf8');
      fs.renameSync(tmpPath, this.persistPath);
    } catch (err) {
      console.warn('OwnifyStore failed to persist state:', (err as Error).message);
    }
  }

  private recordSync(
    userId: string,
    entity: SyncChange['entity'],
    entityId: string,
    operation: SyncChange['operation'],
    updatedAt = Date.now()
  ): number {
    const rev = (this.revisions.get(userId) ?? 0) + 1;
    this.revisions.set(userId, rev);
    const log = this.syncLogByUser.get(userId) ?? [];
    log.push({ id: randomId('chg'), revision: rev, entity, entityId, operation, updatedAt });
    if (log.length > MAX_SYNC_LOG_PER_USER) {
      log.splice(0, log.length - MAX_SYNC_LOG_PER_USER);
    }
    this.syncLogByUser.set(userId, log);
    this.schedulePersist();
    return rev;
  }

  getSyncCursor(userId: string): number {
    return this.revisions.get(userId) ?? 0;
  }

  // ── Users & Auth ───────────────────────────────────────────────────────────

  toPublicUser(user: User): PublicUser {
    const { passwordHash: _ph, ...pub } = user;
    return pub;
  }

  registerUser(input: {
    email: string;
    password: string;
    displayName?: string;
  }): { user: PublicUser; token: string; session: UserSession } {
    const email = normalizeEmail(input.email);
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error('Please provide a valid email address.');
    }
    if (!input.password || input.password.length < 8) {
      throw new Error('Password must be at least 8 characters long.');
    }
    if (this.usersByEmail.has(email)) {
      const err = new Error('An Ownify account with that email already exists.') as Error & {
        status?: number;
      };
      err.status = 409;
      throw err;
    }

    const now = Date.now();
    const user: User = {
      id: randomId('usr'),
      email,
      displayName: input.displayName?.trim() || email.split('@')[0],
      passwordHash: hashPassword(input.password),
      preferences: { defaultQuality: 'lossless', preferLocalSource: true },
      createdAt: now,
      updatedAt: now,
    };

    this.users.set(user.id, user);
    this.usersByEmail.set(email, user.id);
    this.schedulePersist();

    const { token, session } = this.createUserSession(user.id);
    return { user: this.toPublicUser(user), token, session };
  }

  loginUser(input: {
    email: string;
    password: string;
  }): { user: PublicUser; token: string; session: UserSession } {
    const email = normalizeEmail(input.email);
    const userId = this.usersByEmail.get(email);
    const user = userId ? this.users.get(userId) : undefined;
    if (!user || !verifyPassword(input.password ?? '', user.passwordHash)) {
      const err = new Error('Invalid email or password.') as Error & { status?: number };
      err.status = 401;
      throw err;
    }
    const { token, session } = this.createUserSession(user.id);
    return { user: this.toPublicUser(user), token, session };
  }

  createUserSession(
    userId: string,
    deviceId?: string,
    ttlMs = SESSION_TTL_MS
  ): { token: string; session: UserSession } {
    const token = generateOpaqueToken();
    const tokenHash = hashToken(token);
    const now = Date.now();
    const session: UserSession = {
      id: randomId('ses'),
      userId,
      tokenHash,
      deviceId,
      createdAt: now,
      expiresAt: now + ttlMs,
    };
    this.sessions.set(tokenHash, session);
    this.schedulePersist();
    return { token, session };
  }

  authenticateSessionToken(token: string): { user: User; session: UserSession } | null {
    if (!token) return null;
    const tokenHash = hashToken(token);
    const session = this.sessions.get(tokenHash);
    if (!session) return null;
    if (Date.now() > session.expiresAt) {
      this.sessions.delete(tokenHash);
      this.schedulePersist();
      return null;
    }
    if (session.deviceId) {
      const device = this.devices.get(session.deviceId);
      if (!device || device.revokedAt) {
        this.sessions.delete(tokenHash);
        this.schedulePersist();
        return null;
      }
    }
    const user = this.users.get(session.userId);
    if (!user) return null;
    return { user, session };
  }

  revokeSessionToken(token: string): boolean {
    const tokenHash = hashToken(token);
    const deleted = this.sessions.delete(tokenHash);
    if (deleted) this.schedulePersist();
    return deleted;
  }

  getUserById(userId: string): User | undefined {
    return this.users.get(userId);
  }

  updatePreferences(userId: string, patch: UserPreferences): PublicUser {
    const user = this.users.get(userId);
    if (!user) throw new Error('User not found.');
    const now = Date.now();
    user.preferences = { ...user.preferences, ...patch };
    user.updatedAt = now;
    this.recordSync(userId, 'preferences', userId, 'upsert', now);
    return this.toPublicUser(user);
  }

  // ── Devices ────────────────────────────────────────────────────────────────

  toPublicDevice(device: Device): PublicDevice {
    const { tokenHash: _th, ...pub } = device;
    return pub;
  }

  registerDevice(
    userId: string,
    input: { name: string; platform?: string; kind?: DeviceKind; capabilities?: string[] }
  ): { device: PublicDevice; deviceToken: string } {
    const name = input.name.trim();
    if (!name) throw new Error('Device name is required.');
    const deviceToken = generateOpaqueToken();
    const tokenHash = hashToken(deviceToken);
    const now = Date.now();
    const device: Device = {
      id: randomId('dev'),
      userId,
      name: name.slice(0, 80),
      platform: (input.platform ?? 'unknown').slice(0, 40),
      kind: input.kind ?? 'web',
      tokenHash,
      capabilities: input.capabilities ?? [],
      status: 'online',
      lastSeenAt: now,
      createdAt: now,
    };
    this.devices.set(device.id, device);
    this.devicesByTokenHash.set(tokenHash, device.id);
    this.recordSync(userId, 'device', device.id, 'upsert', now);
    return { device: this.toPublicDevice(device), deviceToken };
  }

  authenticateDeviceToken(token: string): Device | null {
    if (!token) return null;
    const tokenHash = hashToken(token);
    const deviceId = this.devicesByTokenHash.get(tokenHash);
    if (!deviceId) return null;
    const device = this.devices.get(deviceId);
    if (!device || device.revokedAt) return null;
    return device;
  }

  listDevices(userId: string): PublicDevice[] {
    return Array.from(this.devices.values())
      .filter((d) => d.userId === userId)
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
      .map((d) => this.toPublicDevice(d));
  }

  getDevice(userId: string, deviceId: string): Device | null {
    const device = this.devices.get(deviceId);
    if (!device || device.userId !== userId) return null;
    return device;
  }

  updateDeviceStatus(
    userId: string,
    deviceId: string,
    status: 'online' | 'offline'
  ): PublicDevice {
    const device = this.getDevice(userId, deviceId);
    if (!device) throw new Error('Device not found.');
    if (device.revokedAt) throw new Error('Device has been revoked.');
    const now = Date.now();
    device.status = status;
    device.lastSeenAt = now;
    this.updateDeviceSourceAvailability(userId, deviceId, status === 'online' ? 'remote' : 'unavailable');
    this.recordSync(userId, 'device', device.id, 'upsert', now);
    return this.toPublicDevice(device);
  }

  revokeDevice(userId: string, deviceId: string): PublicDevice {
    const device = this.getDevice(userId, deviceId);
    if (!device) throw new Error('Device not found.');
    const now = Date.now();
    device.status = 'revoked';
    device.revokedAt = now;
    this.devicesByTokenHash.delete(device.tokenHash);
    for (const [tokHash, sess] of this.sessions.entries()) {
      if (sess.deviceId === deviceId) this.sessions.delete(tokHash);
    }
    for (const ps of this.playbackSessions.values()) {
      if (ps.targetDeviceId === deviceId) ps.revokedAt = now;
    }
    this.updateDeviceSourceAvailability(userId, deviceId, 'unavailable');
    this.recordSync(userId, 'device', device.id, 'delete', now);
    return this.toPublicDevice(device);
  }

  private updateDeviceSourceAvailability(
    userId: string,
    deviceId: string,
    availability: AvailabilityStatus
  ): void {
    const now = Date.now();
    for (const src of this.sources.values()) {
      if (src.userId === userId && src.deviceId === deviceId && !src.deletedAt) {
        src.availability = availability;
        src.updatedAt = now;
      }
    }
    for (const ref of this.sourceRefs.values()) {
      if (ref.userId === userId && ref.sourceDeviceId === deviceId && !ref.deletedAt) {
        ref.availability = availability;
        ref.updatedAt = now;
      }
    }
  }

  // ── Storage Connections (encrypted credentials) ────────────────────────────

  toPublicConnection(conn: StorageConnection): PublicStorageConnection {
    const { encryptedCredential: _ec, ...pub } = conn;
    return pub;
  }

  upsertStorageConnection(
    userId: string,
    input: {
      provider: string;
      accountEmail?: string;
      accountName?: string;
      scope?: string;
      credentialPlaintext?: string;
      status?: StorageConnection['status'];
    }
  ): PublicStorageConnection {
    const existing = Array.from(this.connections.values()).find(
      (c) =>
        c.userId === userId &&
        c.provider === input.provider &&
        (input.accountEmail ? c.accountEmail === input.accountEmail : true)
    );
    const now = Date.now();
    const encryptedCredential = input.credentialPlaintext
      ? encryptSecret(input.credentialPlaintext)
      : existing?.encryptedCredential;

    if (existing) {
      existing.accountEmail = input.accountEmail ?? existing.accountEmail;
      existing.accountName = input.accountName ?? existing.accountName;
      existing.scope = input.scope ?? existing.scope;
      existing.encryptedCredential = encryptedCredential;
      existing.status = input.status ?? 'connected';
      existing.updatedAt = now;
      this.schedulePersist();
      return this.toPublicConnection(existing);
    }

    const conn: StorageConnection = {
      id: randomId('conn'),
      userId,
      provider: input.provider,
      accountEmail: input.accountEmail,
      accountName: input.accountName,
      scope: input.scope,
      encryptedCredential,
      status: input.status ?? 'connected',
      createdAt: now,
      updatedAt: now,
    };
    this.connections.set(conn.id, conn);
    this.schedulePersist();
    return this.toPublicConnection(conn);
  }

  listConnections(userId: string): PublicStorageConnection[] {
    return Array.from(this.connections.values())
      .filter((c) => c.userId === userId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((c) => this.toPublicConnection(c));
  }

  getDecryptedCredential(userId: string, connectionId: string): string | null {
    const conn = this.connections.get(connectionId);
    if (!conn || conn.userId !== userId || !conn.encryptedCredential) return null;
    if (conn.status === 'revoked') return null;
    return decryptSecret(conn.encryptedCredential);
  }

  revokeStorageConnection(userId: string, connectionId: string): PublicStorageConnection | null {
    const conn = this.connections.get(connectionId);
    if (!conn || conn.userId !== userId) return null;
    const now = Date.now();
    conn.status = 'revoked';
    conn.encryptedCredential = undefined;
    conn.updatedAt = now;

    for (const src of this.sources.values()) {
      if (src.userId === userId && src.connectionId === connectionId && !src.deletedAt) {
        src.availability = 'unavailable';
        src.updatedAt = now;
        this.recordSync(userId, 'source', src.id, 'upsert', now);
      }
    }
    for (const ref of this.sourceRefs.values()) {
      if (ref.userId === userId) {
        const src = this.sources.get(ref.sourceId);
        if (src?.connectionId === connectionId) {
          ref.availability = 'unavailable';
          ref.updatedAt = now;
        }
      }
    }
    this.schedulePersist();
    return this.toPublicConnection(conn);
  }

  // ── Music Sources ──────────────────────────────────────────────────────────

  createSource(
    userId: string,
    input: {
      provider: string;
      label: string;
      connectionId?: string;
      deviceId?: string;
      rootRef?: string;
      legacySourceId?: string;
      availability?: AvailabilityStatus;
    }
  ): MusicSourceRecord {
    const now = Date.now();
    const record: MusicSourceRecord = {
      id: randomId('src'),
      userId,
      provider: input.provider,
      label: input.label.trim().slice(0, 120) || input.provider,
      connectionId: input.connectionId,
      deviceId: input.deviceId,
      rootRef: input.rootRef,
      legacySourceId: input.legacySourceId,
      availability:
        input.availability ?? (input.provider === 'remote-desktop' ? 'remote' : 'available'),
      trackCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.sources.set(record.id, record);
    this.recordSync(userId, 'source', record.id, 'upsert', now);
    return record;
  }

  getSource(userId: string, sourceId: string): MusicSourceRecord | null {
    const src = this.sources.get(sourceId);
    if (!src || src.userId !== userId || src.deletedAt) return null;
    return src;
  }

  listSources(userId: string): MusicSourceRecord[] {
    return Array.from(this.sources.values())
      .filter((s) => s.userId === userId && !s.deletedAt)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  setSourceAvailability(
    userId: string,
    sourceId: string,
    availability: AvailabilityStatus
  ): MusicSourceRecord | null {
    const src = this.getSource(userId, sourceId);
    if (!src) return null;
    const now = Date.now();
    src.availability = availability;
    src.updatedAt = now;
    this.recordSync(userId, 'source', src.id, 'upsert', now);
    return src;
  }

  disconnectSource(userId: string, sourceId: string): boolean {
    const src = this.getSource(userId, sourceId);
    if (!src) return false;
    const now = Date.now();
    src.deletedAt = now;
    src.availability = 'unavailable';
    src.updatedAt = now;

    for (const ref of this.sourceRefs.values()) {
      if (ref.userId === userId && ref.sourceId === sourceId && !ref.deletedAt) {
        ref.deletedAt = now;
        ref.availability = 'unavailable';
        ref.updatedAt = now;
        this.recordSync(userId, 'track', ref.trackId, 'upsert', now);
      }
    }
    this.recordSync(userId, 'source', src.id, 'delete', now);
    return true;
  }

  /**
   * Clears all synced sources, track records, and source file references for a
   * single user so they can start over cleanly without touching their account,
   * original audio files, or any other user's data.
   */
  clearUserLibrary(
    userId: string,
    options?: { includeHistory?: boolean; includeRevokedDevices?: boolean }
  ): { clearedSources: number; clearedTracks: number; clearedRefs: number } {
    const now = Date.now();
    let clearedSources = 0;
    let clearedTracks = 0;
    let clearedRefs = 0;

    for (const [id, src] of this.sources.entries()) {
      if (src.userId === userId) {
        this.sources.delete(id);
        clearedSources += 1;
      }
    }
    for (const [id, ref] of this.sourceRefs.entries()) {
      if (ref.userId === userId) {
        this.sourceRefs.delete(id);
        clearedRefs += 1;
      }
    }
    for (const [id, trk] of this.tracks.entries()) {
      if (trk.userId === userId) {
        this.tracks.delete(id);
        clearedTracks += 1;
      }
    }
    for (const [id, ps] of this.playbackSessions.entries()) {
      if (ps.userId === userId) {
        this.playbackSessions.delete(id);
      }
    }
    if (options?.includeHistory) {
      this.historyByUser.delete(userId);
    }
    if (options?.includeRevokedDevices) {
      for (const [id, dev] of this.devices.entries()) {
        if (dev.userId === userId && dev.revokedAt) {
          this.devices.delete(id);
        }
      }
    }
    this.recordSync(userId, 'source', 'library_clear', 'delete', now);
    return { clearedSources, clearedTracks, clearedRefs };
  }

  // ── Unified Tracks & Duplicate Detection ───────────────────────────────────

  upsertSourceTracks(
    userId: string,
    sourceId: string,
    inputs: TrackIngestInput[],
    options?: { availability?: AvailabilityStatus; markMissingUnavailable?: boolean }
  ): { added: number; updated: number; linkedDuplicates: number; tracks: UnifiedTrackView[] } {
    const source = this.getSource(userId, sourceId);
    if (!source) throw new Error('Source not found.');

    const now = Date.now();
    const refAvailability: AvailabilityStatus =
      options?.availability ??
      (source.provider === 'remote-desktop'
        ? source.deviceId && this.devices.get(source.deviceId)?.status === 'online'
          ? 'remote'
          : 'unavailable'
        : 'available');

    // Index existing user tracks for fast duplicate lookup
    const byFingerprint = new Map<string, UnifiedTrack>();
    const bySoftKey = new Map<string, UnifiedTrack>();
    for (const t of this.tracks.values()) {
      if (t.userId !== userId || t.deletedAt) continue;
      if (t.fingerprint) byFingerprint.set(t.fingerprint, t);
      if (t.softKey) bySoftKey.set(t.softKey, t);
    }

    const existingRefsByExtId = new Map<string, SourceFileRef>();
    for (const r of this.sourceRefs.values()) {
      if (r.userId === userId && r.sourceId === sourceId) {
        existingRefsByExtId.set(r.externalFileId, r);
      }
    }

    const seenExtIds = new Set<string>();
    const touchedTrackIds = new Set<string>();
    let added = 0;
    let updated = 0;
    let linkedDuplicates = 0;

    for (const item of inputs) {
      if (!item.externalFileId) continue;
      seenExtIds.add(item.externalFileId);

      const title = item.title?.trim() || stripExtension(item.name);
      const artist = item.artist?.trim() || undefined;
      const album = item.album?.trim() || undefined;
      const softKey = computeSoftKey({
        title: item.title,
        artist: item.artist,
        duration: item.duration,
        size: item.size,
      });

      const existingRef = existingRefsByExtId.get(item.externalFileId);
      if (existingRef) {
        existingRef.fileName = item.name;
        existingRef.folderPath = item.folderPath ?? existingRef.folderPath;
        existingRef.size = item.size;
        existingRef.mimeType = item.mimeType;
        existingRef.lastModified = item.lastModified ?? existingRef.lastModified;
        existingRef.resourceKey = item.resourceKey ?? existingRef.resourceKey;
        existingRef.availability = refAvailability;
        existingRef.deletedAt = undefined;
        existingRef.updatedAt = now;

        const track = this.tracks.get(existingRef.trackId);
        if (track) {
          track.title = item.title?.trim() || track.title;
          track.artist = artist ?? track.artist;
          track.album = album ?? track.album;
          track.artworkRef = item.artworkRef ?? track.artworkRef;
          track.duration = item.duration ?? track.duration;
          track.format = item.format ?? extractFormat(item.name, item.mimeType) ?? track.format;
          track.trackNumber = item.trackNumber ?? track.trackNumber;
          track.fingerprint = item.fingerprint ?? track.fingerprint;
          track.softKey = softKey ?? track.softKey;
          track.updatedAt = now;
          touchedTrackIds.add(track.id);
        }
        updated += 1;
        continue;
      }

      // Check for duplicate across existing user tracks (strict fingerprint or full softKey)
      let track =
        (item.fingerprint ? byFingerprint.get(item.fingerprint) : undefined) ??
        (softKey ? bySoftKey.get(softKey) : undefined);

      if (track) {
        linkedDuplicates += 1;
      } else {
        track = {
          id: randomId('trk'),
          userId,
          title,
          artist,
          album,
          artworkRef: item.artworkRef,
          duration: item.duration,
          format: item.format ?? extractFormat(item.name, item.mimeType),
          trackNumber: item.trackNumber,
          fingerprint: item.fingerprint,
          softKey,
          createdAt: now,
          updatedAt: now,
        };
        this.tracks.set(track.id, track);
        if (track.fingerprint) byFingerprint.set(track.fingerprint, track);
        if (track.softKey) bySoftKey.set(track.softKey, track);
        added += 1;
      }

      const ref: SourceFileRef = {
        id: randomId('ref'),
        userId,
        trackId: track.id,
        sourceId,
        provider: source.provider,
        externalFileId: item.externalFileId,
        sourceDeviceId: item.sourceDeviceId ?? source.deviceId,
        fileName: item.name,
        folderPath: item.folderPath,
        size: item.size,
        mimeType: item.mimeType,
        lastModified: item.lastModified,
        resourceKey: item.resourceKey,
        availability: refAvailability,
        createdAt: now,
        updatedAt: now,
      };
      this.sourceRefs.set(ref.id, ref);
      touchedTrackIds.add(track.id);
    }

    if (options?.markMissingUnavailable) {
      for (const [extId, ref] of existingRefsByExtId.entries()) {
        if (!seenExtIds.has(extId) && !ref.deletedAt) {
          ref.availability = 'unavailable';
          ref.updatedAt = now;
          touchedTrackIds.add(ref.trackId);
        }
      }
    }

    const activeCount = Array.from(this.sourceRefs.values()).filter(
      (r) => r.userId === userId && r.sourceId === sourceId && !r.deletedAt
    ).length;
    source.trackCount = activeCount;
    source.lastSyncedAt = now;
    source.availability = refAvailability;
    source.updatedAt = now;

    if (source.connectionId) {
      const conn = this.connections.get(source.connectionId);
      if (conn && conn.userId === userId) {
        conn.lastSyncedAt = now;
        conn.updatedAt = now;
      }
    }

    for (const trackId of touchedTrackIds) {
      this.recordSync(userId, 'track', trackId, 'upsert', now);
    }
    this.recordSync(userId, 'source', source.id, 'upsert', now);

    return {
      added,
      updated,
      linkedDuplicates,
      tracks: Array.from(touchedTrackIds)
        .map((id) => this.getTrackView(userId, id))
        .filter((t): t is UnifiedTrackView => Boolean(t)),
    };
  }

  private buildTrackView(track: UnifiedTrack): UnifiedTrackView {
    const refs = Array.from(this.sourceRefs.values())
      .filter((r) => r.userId === track.userId && r.trackId === track.id && !r.deletedAt)
      .map((r) => ({
        id: r.id,
        sourceId: r.sourceId,
        provider: r.provider,
        externalFileId: r.externalFileId,
        sourceDeviceId: r.sourceDeviceId,
        fileName: r.fileName,
        folderPath: r.folderPath,
        size: r.size,
        mimeType: r.mimeType,
        lastModified: r.lastModified,
        availability: r.availability,
      }));
    return {
      ...track,
      availability: pickBestAvailability(refs.map((r) => r.availability)),
      sources: refs,
    };
  }

  getTrackView(userId: string, trackId: string): UnifiedTrackView | null {
    const track = this.tracks.get(trackId);
    if (!track || track.userId !== userId || track.deletedAt) return null;
    return this.buildTrackView(track);
  }

  getSourceFileRef(userId: string, refId: string): SourceFileRef | null {
    const ref = this.sourceRefs.get(refId);
    if (!ref || ref.userId !== userId || ref.deletedAt) return null;
    return ref;
  }

  listTracks(
    userId: string,
    opts?: {
      query?: string;
      provider?: string;
      sourceId?: string;
      availability?: AvailabilityStatus;
      limit?: number;
      offset?: number;
    }
  ): { items: UnifiedTrackView[]; total: number; limit: number; offset: number } {
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
    const offset = Math.max(0, opts?.offset ?? 0);
    const q = opts?.query?.trim().toLowerCase() ?? '';

    const views: UnifiedTrackView[] = [];
    for (const track of this.tracks.values()) {
      if (track.userId !== userId || track.deletedAt) continue;
      const view = this.buildTrackView(track);

      if (opts?.provider && !view.sources.some((s) => s.provider === opts.provider)) continue;
      if (opts?.sourceId && !view.sources.some((s) => s.sourceId === opts.sourceId)) continue;
      if (opts?.availability && view.availability !== opts.availability) continue;

      if (q) {
        const hay = [
          view.title,
          view.artist ?? '',
          view.album ?? '',
          ...view.sources.map((s) => `${s.fileName} ${s.folderPath ?? ''}`),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) continue;
      }

      views.push(view);
    }

    views.sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      items: views.slice(offset, offset + limit),
      total: views.length,
      limit,
      offset,
    };
  }

  // ── Playlists, Favourites & History ────────────────────────────────────────

  listPlaylists(userId: string, includeDeleted = false): PlaylistRecord[] {
    return Array.from(this.playlists.values())
      .filter((p) => p.userId === userId && (includeDeleted || !p.deletedAt))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getPlaylist(userId: string, playlistId: string): PlaylistRecord | null {
    const p = this.playlists.get(playlistId);
    if (!p || p.userId !== userId || p.deletedAt) return null;
    return p;
  }

  upsertPlaylist(
    userId: string,
    input: { id?: string; name: string; trackIds?: string[]; updatedAt?: number }
  ): { playlist: PlaylistRecord; applied: boolean } {
    const now = Date.now();
    const clientUpdatedAt = input.updatedAt ?? now;
    const existing = input.id ? this.playlists.get(input.id) : undefined;

    if (existing) {
      if (existing.userId !== userId) {
        throw new Error('Forbidden');
      }
      // Last-write-wins conflict protection: never overwrite a newer server record
      if (clientUpdatedAt < existing.updatedAt) {
        return { playlist: existing, applied: false };
      }
      existing.name = input.name.trim().slice(0, 100) || existing.name;
      if (Array.isArray(input.trackIds)) existing.trackIds = Array.from(new Set(input.trackIds));
      existing.deletedAt = undefined;
      existing.updatedAt = Math.max(now, clientUpdatedAt);
      this.recordSync(userId, 'playlist', existing.id, 'upsert', existing.updatedAt);
      return { playlist: existing, applied: true };
    }

    const playlist: PlaylistRecord = {
      id: input.id && input.id.startsWith('pl_') ? input.id : randomId('pl'),
      userId,
      name: input.name.trim().slice(0, 100) || 'Untitled playlist',
      trackIds: Array.from(new Set(input.trackIds ?? [])),
      createdAt: now,
      updatedAt: Math.max(now, clientUpdatedAt),
    };
    this.playlists.set(playlist.id, playlist);
    this.recordSync(userId, 'playlist', playlist.id, 'upsert', playlist.updatedAt);
    return { playlist, applied: true };
  }

  deletePlaylist(userId: string, playlistId: string, updatedAt = Date.now()): boolean {
    const existing = this.playlists.get(playlistId);
    if (!existing || existing.userId !== userId) return false;
    if (updatedAt < existing.updatedAt) return false;
    existing.deletedAt = updatedAt;
    existing.updatedAt = updatedAt;
    this.recordSync(userId, 'playlist', playlistId, 'delete', updatedAt);
    return true;
  }

  listFavourites(userId: string, includeDeleted = false): FavouriteRecord[] {
    return Array.from(this.favourites.values()).filter(
      (f) => f.userId === userId && (includeDeleted || !f.deletedAt)
    );
  }

  setFavourite(
    userId: string,
    trackId: string,
    liked: boolean,
    updatedAt = Date.now()
  ): { record: FavouriteRecord; applied: boolean } {
    const key = `${userId}:${trackId}`;
    const existing = this.favourites.get(key);
    if (existing && updatedAt < existing.updatedAt) {
      return { record: existing, applied: false };
    }
    const ts = Math.max(Date.now(), updatedAt);
    const record: FavouriteRecord = {
      userId,
      trackId,
      updatedAt: ts,
      deletedAt: liked ? undefined : ts,
    };
    this.favourites.set(key, record);
    this.recordSync(userId, 'favourite', trackId, liked ? 'upsert' : 'delete', ts);
    return { record, applied: true };
  }

  recordPlaybackHistory(
    userId: string,
    input: { trackId: string; sourceRefId?: string; deviceId?: string; positionSeconds?: number }
  ): PlaybackHistoryEntry {
    const now = Date.now();
    const entry: PlaybackHistoryEntry = {
      id: randomId('his'),
      userId,
      trackId: input.trackId,
      sourceRefId: input.sourceRefId,
      deviceId: input.deviceId,
      playedAt: now,
      positionSeconds: input.positionSeconds,
    };
    const list = this.historyByUser.get(userId) ?? [];
    list.unshift(entry);
    if (list.length > MAX_HISTORY_PER_USER) list.length = MAX_HISTORY_PER_USER;
    this.historyByUser.set(userId, list);
    this.recordSync(userId, 'history', entry.id, 'upsert', now);
    return entry;
  }

  listPlaybackHistory(userId: string, limit = 50): PlaybackHistoryEntry[] {
    return (this.historyByUser.get(userId) ?? []).slice(0, Math.max(1, Math.min(200, limit)));
  }

  // ── Playback Sessions ──────────────────────────────────────────────────────

  createPlaybackSession(input: {
    userId: string;
    trackId: string;
    sourceRefId: string;
    provider: string;
    targetDeviceId?: string;
    transport: PlaybackSessionRecord['transport'];
    tokenHash: string;
    ttlMs: number;
  }): PlaybackSessionRecord {
    const now = Date.now();
    const record: PlaybackSessionRecord = {
      id: randomId('pbs'),
      userId: input.userId,
      trackId: input.trackId,
      sourceRefId: input.sourceRefId,
      provider: input.provider,
      targetDeviceId: input.targetDeviceId,
      transport: input.transport,
      tokenHash: input.tokenHash,
      createdAt: now,
      expiresAt: now + input.ttlMs,
    };
    this.playbackSessions.set(record.id, record);
    this.schedulePersist();
    return record;
  }

  getPlaybackSession(sessionId: string): PlaybackSessionRecord | null {
    const ps = this.playbackSessions.get(sessionId);
    if (!ps || ps.revokedAt) return null;
    if (Date.now() > ps.expiresAt) {
      this.playbackSessions.delete(sessionId);
      this.schedulePersist();
      return null;
    }
    return ps;
  }

  revokePlaybackSession(userId: string, sessionId: string): boolean {
    const ps = this.playbackSessions.get(sessionId);
    if (!ps || ps.userId !== userId) return false;
    ps.revokedAt = Date.now();
    this.schedulePersist();
    return true;
  }

  // ── Incremental Sync Pull ──────────────────────────────────────────────────

  pullSync(userId: string, sinceRevision = 0): {
    cursor: number;
    hasFullSnapshot: boolean;
    changes: SyncChange[];
    playlists: PlaylistRecord[];
    favourites: FavouriteRecord[];
    sources: MusicSourceRecord[];
    devices: PublicDevice[];
    history: PlaybackHistoryEntry[];
    preferences: UserPreferences;
  } {
    const cursor = this.getSyncCursor(userId);
    const log = this.syncLogByUser.get(userId) ?? [];
    const changes = log.filter((c) => c.revision > sinceRevision);
    const user = this.users.get(userId);

    return {
      cursor,
      hasFullSnapshot: sinceRevision === 0,
      changes,
      playlists: this.listPlaylists(userId, true),
      favourites: this.listFavourites(userId, true),
      sources: this.listSources(userId),
      devices: this.listDevices(userId),
      history: this.listPlaybackHistory(userId, 50),
      preferences: user?.preferences ?? {},
    };
  }
}

const defaultDataDir =
  process.env.OWNIFY_DATA_DIR?.trim() ||
  (process.env.NODE_ENV === 'test' ? undefined : path.resolve(process.cwd(), '.cache', 'ownify-data'));

export const ownifyStore = new OwnifyStore(defaultDataDir);
