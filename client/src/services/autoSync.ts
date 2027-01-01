import {
  createOwnifyApi,
  getStoredDeviceId,
  getStoredOwnifyToken,
  getStoredSyncCursor,
  setStoredDeviceId,
  setStoredSyncCursor,
  type OwnifyDevice,
  type SyncResponse,
} from './ownifyApi';

export interface SyncableTrack {
  providerFileId: string;
  remoteFileId?: string;
  trackSourceId?: string;
  localSessionId?: string;
  remoteUnifiedTrackId?: string;
  name: string;
  size: number;
  mimeType: string;
  folderPath?: string;
}

export interface SyncableSource {
  id: string;
  kind: 'local' | 'remote';
  label: string;
}

let lastUploadedTrackSig = '';

export function resetAutoSyncState(): void {
  lastUploadedTrackSig = '';
}

export async function ensureDeviceRegistered(
  api: ReturnType<typeof createOwnifyApi>,
  isAppInstalled: boolean,
  knownDevices?: OwnifyDevice[]
): Promise<string> {
  const existing = knownDevices ?? (await api.listDevices()).devices;
  const stored = getStoredDeviceId();
  if (stored && existing.some((d) => d.id === stored && !d.revokedAt)) {
    return stored;
  }
  const platform = typeof navigator !== 'undefined' ? navigator.platform || 'web' : 'web';
  const name = isAppInstalled
    ? `Ownify PWA (${platform})`
    : `Ownify Browser (${platform})`;
  const created = await api.registerDevice({
    name,
    platform,
    kind: isAppInstalled ? 'mobile-pwa' : 'web',
    capabilities: ['local-browser', 'http-range', 'webrtc-client'],
  });
  setStoredDeviceId(created.device.id);
  return created.device.id;
}

/**
 * Automatically pushes metadata for any local or Drive tracks loaded on THIS
 * device (never re-uploading remote-desktop tracks and never uploading audio
 * bytes). Memoizes the track list signature to avoid redundant network calls.
 */
export async function autoSyncDeviceTracks(params: {
  apiBase: string;
  isAppInstalled: boolean;
  loadedSources: SyncableSource[];
  tracks: SyncableTrack[];
  force?: boolean;
}): Promise<boolean> {
  if (!getStoredOwnifyToken()) return false;
  const ownTracks = params.tracks.filter((t) => !t.remoteUnifiedTrackId);
  if (ownTracks.length === 0) return false;

  const sig = ownTracks
    .map((t) => `${t.localSessionId || t.trackSourceId || 'x'}:${t.remoteFileId || t.providerFileId}:${t.size}`)
    .join('|');
  if (!params.force && sig === lastUploadedTrackSig) return false;

  const api = createOwnifyApi(params.apiBase);
  const deviceId = await ensureDeviceRegistered(api, params.isAppInstalled);
  const { sources: existingSources } = await api.listManagedSources();

  const groups = new Map<
    string,
    {
      provider: string;
      label: string;
      legacySourceId?: string;
      rootRef: string;
      tracks: SyncableTrack[];
    }
  >();

  for (const t of ownTracks) {
    const isLocal = Boolean(t.localSessionId);
    const groupKey = isLocal
      ? `local:${t.localSessionId}`
      : `remote:${t.trackSourceId ?? 'cloud'}`;
    const matched = params.loadedSources.find((s) =>
      isLocal ? s.id === t.localSessionId : s.id === t.trackSourceId
    );
    if (!groups.has(groupKey)) {
      groups.set(groupKey, {
        provider: isLocal ? 'local-browser' : 'google-drive',
        label: matched?.label ?? (isLocal ? 'Local Folder' : 'Google Drive'),
        legacySourceId: !isLocal ? t.trackSourceId : undefined,
        rootRef: `${deviceId}:${groupKey}`,
        tracks: [],
      });
    }
    groups.get(groupKey)!.tracks.push(t);
  }

  for (const group of groups.values()) {
    let targetSource = existingSources.find(
      (s) =>
        s.deviceId === deviceId &&
        s.provider === group.provider &&
        s.label === group.label
    );
    if (!targetSource) {
      const created = await api.createManagedSource({
        provider: group.provider,
        label: group.label,
        deviceId,
        rootRef: group.rootRef,
        legacySourceId: group.legacySourceId,
      });
      targetSource = created.source;
    }

    const payload = group.tracks.map((t) => ({
      externalFileId: t.remoteFileId || t.providerFileId,
      name: t.name,
      size: t.size,
      mimeType: t.mimeType,
      folderPath: t.folderPath,
      sourceDeviceId: deviceId,
    }));

    for (let i = 0; i < payload.length; i += 200) {
      const chunk = payload.slice(i, i + 200);
      await api.scanManagedSource(
        targetSource.id,
        chunk,
        i + 200 >= payload.length
      );
    }
  }

  lastUploadedTrackSig = sig;
  return true;
}

/**
 * Automatically pushes playlists, favourites, and recently played changes and
 * returns the merged account snapshot from the server.
 */
export async function autoSyncCollections(params: {
  apiBase: string;
  isAppInstalled: boolean;
  playlists: Array<{ id: string; name: string; trackIds: string[] }>;
  likedTrackIds: string[];
  recentTrackIds: string[];
}): Promise<SyncResponse | null> {
  if (!getStoredOwnifyToken()) return null;
  const api = createOwnifyApi(params.apiBase);
  const deviceId = getStoredDeviceId() ?? (await ensureDeviceRegistered(api, params.isAppInstalled));
  const now = Date.now();
  const res = await api.pushSync({
    since: getStoredSyncCursor(),
    playlists: params.playlists.map((p) => ({
      id: p.id.startsWith('pl_') ? p.id : undefined,
      name: p.name,
      trackIds: p.trackIds,
      updatedAt: now,
    })),
    favourites: params.likedTrackIds.map((trackId) => ({
      trackId,
      liked: true,
      updatedAt: now,
    })),
    history: params.recentTrackIds.slice(0, 15).map((trackId) => ({
      trackId,
      deviceId,
    })),
  });
  setStoredSyncCursor(res.cursor);
  return res;
}
