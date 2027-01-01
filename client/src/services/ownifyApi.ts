import type { AvailabilityStatus } from '../providers/musicSource';

const OWNIFY_TOKEN_KEY = 'ownify.session-token';
const OWNIFY_DEVICE_KEY = 'ownify.device-id';
const OWNIFY_SYNC_CURSOR_KEY = 'ownify.sync-cursor';

export interface OwnifyUser {
  id: string;
  email: string;
  displayName: string;
  preferences: {
    defaultQuality?: 'lossless' | 'auto';
    preferLocalSource?: boolean;
    [key: string]: unknown;
  };
  createdAt: number;
  updatedAt: number;
}

export interface OwnifyDevice {
  id: string;
  userId: string;
  name: string;
  platform: string;
  kind: 'web' | 'mobile-pwa' | 'desktop-agent';
  capabilities: string[];
  status: 'online' | 'offline' | 'revoked';
  connectedNow?: boolean;
  lastSeenAt: number;
  createdAt: number;
  revokedAt?: number;
}

export interface OwnifyConnection {
  id: string;
  provider: string;
  accountEmail?: string;
  accountName?: string;
  scope?: string;
  status: 'connected' | 'reconnecting' | 'revoked' | 'error';
  lastSyncedAt?: number;
  updatedAt: number;
}

export interface OwnifySourceRecord {
  id: string;
  provider: string;
  label: string;
  connectionId?: string;
  deviceId?: string;
  availability: AvailabilityStatus;
  trackCount: number;
  lastSyncedAt?: number;
  updatedAt: number;
}

export interface OwnifyUnifiedTrack {
  id: string;
  title: string;
  artist?: string;
  album?: string;
  format?: string;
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
    availability: AvailabilityStatus;
  }>;
}

export interface TrackMetadataIngest {
  externalFileId: string;
  name: string;
  size: number;
  mimeType: string;
  folderPath?: string;
  sourceDeviceId?: string;
}

export interface SyncResponse {
  cursor: number;
  applied?: number;
  conflictsSkipped?: number;
  playlists: Array<{ id: string; name: string; trackIds: string[]; updatedAt: number; deletedAt?: number }>;
  favourites: Array<{ trackId: string; updatedAt: number; deletedAt?: number }>;
  sources: OwnifySourceRecord[];
  devices: OwnifyDevice[];
  history: Array<{ id: string; trackId: string; playedAt: number }>;
  preferences: OwnifyUser['preferences'];
}

export function getStoredOwnifyToken(): string | null {
  try {
    return localStorage.getItem(OWNIFY_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setStoredOwnifyToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(OWNIFY_TOKEN_KEY, token);
    else localStorage.removeItem(OWNIFY_TOKEN_KEY);
  } catch {
    // ignore storage errors
  }
}

export function getStoredDeviceId(): string | null {
  try {
    return localStorage.getItem(OWNIFY_DEVICE_KEY);
  } catch {
    return null;
  }
}

export function setStoredDeviceId(deviceId: string | null): void {
  try {
    if (deviceId) localStorage.setItem(OWNIFY_DEVICE_KEY, deviceId);
    else localStorage.removeItem(OWNIFY_DEVICE_KEY);
  } catch {
    // ignore storage errors
  }
}

export function getStoredSyncCursor(): number {
  try {
    const val = Number(localStorage.getItem(OWNIFY_SYNC_CURSOR_KEY) ?? 0);
    return Number.isFinite(val) && val >= 0 ? val : 0;
  } catch {
    return 0;
  }
}

export function setStoredSyncCursor(cursor: number): void {
  try {
    localStorage.setItem(OWNIFY_SYNC_CURSOR_KEY, String(cursor));
  } catch {
    // ignore storage errors
  }
}

export function createOwnifyApi(apiBase: string) {
  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = getStoredOwnifyToken();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...((init.headers as Record<string, string>) ?? {}),
    };
    if (token) headers.Authorization = `Bearer ${token}`;

    let res: Response;
    try {
      res = await fetch(`${apiBase}${path}`, { ...init, headers });
    } catch {
      throw new Error(
        'Cannot reach the Ownify server. Make sure the backend server is running and accessible.'
      );
    }
    const contentType = res.headers.get('content-type') ?? '';
    const isJson = contentType.includes('application/json');
    const data = (isJson ? await res.json().catch(() => ({})) : {}) as T & { error?: string };
    if (!res.ok) {
      if (res.status === 404 && !data.error) {
        throw new Error(
          'Ownify API route not found (404). Make sure the server is running the latest Ownify build.'
        );
      }
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  return {
    register(email: string, password: string, displayName?: string) {
      return request<{ user: OwnifyUser; token: string; expiresAt: number }>('/auth/register', {
        method: 'POST',
        body: JSON.stringify({ email, password, displayName }),
      });
    },
    login(email: string, password: string) {
      return request<{ user: OwnifyUser; token: string; expiresAt: number }>('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
    },
    logout() {
      return request<{ ok: boolean }>('/auth/logout', { method: 'POST' });
    },
    me() {
      return request<{
        user: OwnifyUser;
        syncCursor: number;
        connections: OwnifyConnection[];
      }>('/auth/me');
    },
    updatePreferences(preferences: OwnifyUser['preferences']) {
      return request<{ user: OwnifyUser }>('/auth/preferences', {
        method: 'PATCH',
        body: JSON.stringify(preferences),
      });
    },
    listDevices() {
      return request<{ devices: OwnifyDevice[] }>('/devices');
    },
    registerDevice(payload: {
      name: string;
      platform: string;
      kind: 'web' | 'mobile-pwa' | 'desktop-agent';
      capabilities: string[];
    }) {
      return request<{ device: OwnifyDevice; deviceToken: string }>('/devices/register', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },
    revokeDevice(deviceId: string) {
      return request<{ ok: boolean; device: OwnifyDevice }>(`/devices/${encodeURIComponent(deviceId)}/revoke`, {
        method: 'POST',
      });
    },
    listManagedSources() {
      return request<{ sources: OwnifySourceRecord[]; connections: OwnifyConnection[] }>(
        '/library/sources'
      );
    },
    disconnectManagedSource(sourceId: string) {
      return request<{ ok: boolean }>(`/library/sources/${encodeURIComponent(sourceId)}/disconnect`, {
        method: 'POST',
      });
    },
    clearLibrary(options?: { includeHistory?: boolean; includeRevokedDevices?: boolean }) {
      return request<{
        ok: boolean;
        clearedSources: number;
        clearedTracks: number;
        clearedRefs: number;
      }>('/library/clear', {
        method: 'POST',
        body: JSON.stringify(options ?? { includeHistory: true, includeRevokedDevices: true }),
      });
    },
    resolvePlayback(trackId: string, preferredSourceRefId?: string) {
      return request<{
        sessionId: string;
        playbackToken: string;
        expiresAt: number;
        transport: 'local-direct' | 'http-range' | 'webrtc' | 'relay';
        provider: string;
        sourceRefId: string;
        externalFileId: string;
        targetDeviceId?: string;
        streamUrl?: string;
        relayUrl?: string;
        signalingUrl?: string;
        iceServers?: RTCIceServer[];
        hasTurnRelay?: boolean;
      }>(`/playback/${encodeURIComponent(trackId)}/resolve`, {
        method: 'POST',
        body: JSON.stringify({
          preferredSourceRefId,
          deviceId: getStoredDeviceId() ?? undefined,
        }),
      });
    },
    createManagedSource(payload: {
      provider: string;
      label: string;
      deviceId?: string;
      rootRef?: string;
      legacySourceId?: string;
    }) {
      return request<{ source: OwnifySourceRecord }>('/library/sources', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },
    scanManagedSource(
      sourceId: string,
      tracks: TrackMetadataIngest[],
      markMissingUnavailable = true
    ) {
      return request<{
        sourceId: string;
        added: number;
        updated: number;
        linkedDuplicates: number;
        trackCount: number;
      }>(`/library/sources/${encodeURIComponent(sourceId)}/scan`, {
        method: 'POST',
        body: JSON.stringify({ tracks, markMissingUnavailable }),
      });
    },
    listUnifiedTracks(params?: {
      q?: string;
      sourceId?: string;
      provider?: string;
      limit?: number;
      offset?: number;
    }) {
      const qs = new URLSearchParams();
      if (params?.q) qs.set('q', params.q);
      if (params?.sourceId) qs.set('sourceId', params.sourceId);
      if (params?.provider) qs.set('provider', params.provider);
      qs.set('limit', String(params?.limit ?? 100));
      qs.set('offset', String(params?.offset ?? 0));
      return request<{
        items: OwnifyUnifiedTrack[];
        total: number;
        limit: number;
        offset: number;
      }>(`/library/tracks?${qs.toString()}`);
    },
    pushSync(payload: {
      since: number;
      playlists?: Array<{ id?: string; name: string; trackIds?: string[]; updatedAt?: number }>;
      favourites?: Array<{ trackId: string; liked: boolean; updatedAt?: number }>;
      history?: Array<{ trackId: string; deviceId?: string }>;
      preferences?: OwnifyUser['preferences'];
    }) {
      return request<SyncResponse>('/sync', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },
    pullSync(since: number) {
      return request<SyncResponse>(`/sync?since=${encodeURIComponent(String(since))}`);
    },
  };
}
