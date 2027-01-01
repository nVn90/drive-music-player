import { useEffect, useMemo, useState } from 'react';
import {
  createOwnifyApi,
  getStoredDeviceId,
  getStoredOwnifyToken,
  getStoredSyncCursor,
  setStoredDeviceId,
  setStoredOwnifyToken,
  setStoredSyncCursor,
  type OwnifyConnection,
  type OwnifyDevice,
  type OwnifySourceRecord,
  type OwnifyUnifiedTrack,
  type OwnifyUser,
} from '../services/ownifyApi';
import { availabilityLabel } from '../providers/musicSource';
import { resetAutoSyncState } from '../services/autoSync';
import {
  isTauriDesktop,
  nativeAddApprovedFolder,
  nativeAttachSession,
  nativeGetStatus,
  nativeRegisterDevice,
  nativeScanAndSyncFolders,
  nativeStartStream,
  nativeStopStream,
  type NativeAgentStatus,
} from '../services/nativeDesktopBridge';

export type EcosystemTab = 'account' | 'library' | 'devices' | 'sources' | 'settings';

interface LocalSourceSummary {
  id: string;
  kind: 'local' | 'remote';
  label: string;
  trackCount: number;
}

interface LoadedTrackSummary {
  providerFileId: string;
  remoteFileId?: string;
  trackSourceId?: string;
  localSessionId?: string;
  name: string;
  size: number;
  mimeType: string;
  folderPath?: string;
}

interface OwnifyEcosystemDrawerProps {
  open: boolean;
  initialTab: EcosystemTab;
  apiBase: string;
  isAppInstalled: boolean;
  hasGoogleAuth: boolean;
  googleEmail?: string;
  loadedSources: LocalSourceSummary[];
  loadedTracks: LoadedTrackSummary[];
  playlists: Array<{ id: string; name: string; trackIds: string[] }>;
  likedTrackIds: string[];
  recentTrackIds: string[];
  onClose: () => void;
  onConnectDrive: () => void;
  onAddLocalSource: () => void;
  onClearLibrary?: () => void;
  onPlayRemoteTrack?: (track: {
    id: string;
    name: string;
    mimeType: string;
    size: number;
    folderPath?: string;
    streamUrl: string;
  }) => void;
  onUserChange?: (user: OwnifyUser | null) => void;
}

function formatRelativeTime(ts?: number): string {
  if (!ts) return 'Never';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return new Date(ts).toLocaleDateString();
}

export function OwnifyEcosystemDrawer({
  open,
  initialTab,
  apiBase,
  isAppInstalled,
  hasGoogleAuth,
  googleEmail,
  loadedSources,
  loadedTracks,
  playlists,
  likedTrackIds,
  recentTrackIds,
  onClose,
  onConnectDrive,
  onAddLocalSource,
  onClearLibrary,
  onPlayRemoteTrack,
  onUserChange,
}: OwnifyEcosystemDrawerProps) {
  const api = useMemo(() => createOwnifyApi(apiBase), [apiBase]);
  const [tab, setTab] = useState<EcosystemTab>(initialTab);
  const [user, setUser] = useState<OwnifyUser | null>(null);
  const [devices, setDevices] = useState<OwnifyDevice[]>([]);
  const [sources, setSources] = useState<OwnifySourceRecord[]>([]);
  const [connections, setConnections] = useState<OwnifyConnection[]>([]);
  const [unifiedTracks, setUnifiedTracks] = useState<OwnifyUnifiedTrack[]>([]);
  const [unifiedTotal, setUnifiedTotal] = useState(0);
  const [libraryQuery, setLibraryQuery] = useState('');
  const [librarySourceFilter, setLibrarySourceFilter] = useState('');
  const [syncCursor, setSyncCursor] = useState<number>(() => getStoredSyncCursor());
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [deviceName, setDeviceName] = useState(() =>
    isAppInstalled ? 'Ownify PWA' : 'Ownify Web Browser'
  );
  const [agentName, setAgentName] = useState('Home PC Agent');
  const [agentSetup, setAgentSetup] = useState<{
    deviceId: string;
    sourceId: string;
    deviceToken: string;
    sessionToken: string;
  } | null>(null);
  const inDesktopApp = useMemo(() => isTauriDesktop(), []);
  const [nativeStatus, setNativeStatus] = useState<NativeAgentStatus | null>(null);
  const [nativeFolderPath, setNativeFolderPath] = useState('');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab, open]);

  useEffect(() => {
    if (!open || tab !== 'library' || !getStoredOwnifyToken()) return;
    void refreshUnifiedLibrary();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tab]);

  useEffect(() => {
    if (!open) return;
    const token = getStoredOwnifyToken();
    if (!token) {
      setUser(null);
      return;
    }
    void refreshAccountState();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open || !inDesktopApp) return;
    const refreshNative = async () => {
      try {
        const st = await nativeGetStatus();
        if (st) {
          setNativeStatus(st);
          setNativeFolderPath((prev) => prev || st.default_music_dir || '');
        }
      } catch {
        // ignore bridge read errors
      }
    };
    void refreshNative();
    const timer = window.setInterval(() => void refreshNative(), 4000);
    return () => window.clearInterval(timer);
  }, [open, inDesktopApp]);

  function resolveServerOrigin(): string {
    if (/^https?:\/\//i.test(apiBase)) {
      return apiBase.replace(/\/api\/?$/, '');
    }
    return window.location.origin;
  }

  async function handleNativeAddAndStreamFolder(): Promise<void> {
    if (!user) {
      setErrorMessage('Sign in to your Ownify account first.');
      return;
    }
    const targetPath = nativeFolderPath.trim();
    if (!targetPath) {
      setErrorMessage('Enter a music folder path on this computer.');
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const token = getStoredOwnifyToken();
      if (!token) throw new Error('Please sign in first.');
      await nativeAttachSession(resolveServerOrigin(), token);

      let st = await nativeGetStatus();
      if (!st?.device_id) {
        await nativeRegisterDevice(agentName.trim() || 'Ownify Desktop PC');
      }
      const added = await nativeAddApprovedFolder(targetPath);
      const count = await nativeScanAndSyncFolders();
      await nativeStartStream();
      st = await nativeGetStatus();
      setNativeStatus(st);
      setStatusMessage(
        `Added "${added.label}" and synced ${count} song(s)! Streaming live to all your Ownify devices.`
      );
      await refreshAccountState();
    } catch (err) {
      setErrorMessage((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function refreshAccountState(): Promise<void> {
    try {
      const me = await api.me();
      setUser(me.user);
      setConnections(me.connections);
      setSyncCursor(me.syncCursor);
      onUserChange?.(me.user);
      if (inDesktopApp) {
        const tok = getStoredOwnifyToken();
        if (tok) {
          void nativeAttachSession(resolveServerOrigin(), tok).catch(() => {});
        }
      }
      const [devRes, srcRes, trkRes] = await Promise.all([
        api.listDevices(),
        api.listManagedSources(),
        api.listUnifiedTracks({
          q: libraryQuery.trim() || undefined,
          sourceId: librarySourceFilter || undefined,
          limit: 200,
        }),
      ]);
      setDevices(devRes.devices);
      setSources(srcRes.sources);
      setConnections(srcRes.connections);
      setUnifiedTracks(trkRes.items);
      setUnifiedTotal(trkRes.total);
    } catch {
      setStoredOwnifyToken(null);
      setUser(null);
      onUserChange?.(null);
    }
  }

  async function refreshUnifiedLibrary(q = libraryQuery, sourceId = librarySourceFilter): Promise<void> {
    if (!getStoredOwnifyToken()) return;
    try {
      const trkRes = await api.listUnifiedTracks({
        q: q.trim() || undefined,
        sourceId: sourceId || undefined,
        limit: 200,
      });
      setUnifiedTracks(trkRes.items);
      setUnifiedTotal(trkRes.total);
    } catch (err) {
      setErrorMessage((err as Error).message);
    }
  }

  async function handleAuthSubmit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const result =
        authMode === 'register'
          ? await api.register(email.trim(), password, displayName.trim() || undefined)
          : await api.login(email.trim(), password);
      setStoredOwnifyToken(result.token);
      setUser(result.user);
      setPassword('');
      onUserChange?.(result.user);
      setStatusMessage(
        authMode === 'register'
          ? 'Ownify account created. Your music stays in its original storage.'
          : 'Signed in to Ownify.'
      );
      await refreshAccountState();
    } catch (err) {
      setErrorMessage((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleLogout(): Promise<void> {
    setBusy(true);
    setErrorMessage(null);
    try {
      await api.logout();
    } catch {
      // clear local token even if session already expired
    } finally {
      setStoredOwnifyToken(null);
      setUser(null);
      setDevices([]);
      setSources([]);
      setConnections([]);
      onUserChange?.(null);
      setStatusMessage('Signed out of Ownify. Local files remain on this device.');
      setBusy(false);
    }
  }

  async function handleRegisterCurrentDevice(): Promise<void> {
    if (!user) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const platform = navigator.platform || 'web';
      const result = await api.registerDevice({
        name: deviceName.trim() || 'Ownify Browser',
        platform,
        kind: isAppInstalled ? 'mobile-pwa' : 'web',
        capabilities: ['local-browser', 'http-range', 'webrtc-client'],
      });
      setStoredDeviceId(result.device.id);
      setStatusMessage(`Registered "${result.device.name}" with your Ownify account.`);
      await refreshAccountState();
    } catch (err) {
      setErrorMessage((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeDevice(id: string): Promise<void> {
    setBusy(true);
    setErrorMessage(null);
    try {
      await api.revokeDevice(id);
      if (getStoredDeviceId() === id) setStoredDeviceId(null);
      setStatusMessage('Device access revoked.');
      await refreshAccountState();
    } catch (err) {
      setErrorMessage((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateDesktopAgent(): Promise<void> {
    if (!user) return;
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const reg = await api.registerDevice({
        name: agentName.trim() || 'Home PC Agent',
        platform: navigator.platform || 'desktop',
        kind: 'desktop-agent',
        capabilities: ['range-read', 'relay-stream', 'sha256-fingerprint'],
      });
      const src = await api.createManagedSource({
        provider: 'remote-desktop',
        label: `${reg.device.name} Music`,
        deviceId: reg.device.id,
        rootRef: `${reg.device.id}:desktop`,
      });
      setAgentSetup({
        deviceId: reg.device.id,
        sourceId: src.source.id,
        deviceToken: reg.deviceToken,
        sessionToken: getStoredOwnifyToken() ?? '',
      });
      setStatusMessage('Desktop Agent created! Run the command below on the computer holding your music.');
      await refreshAccountState();
    } catch (err) {
      setErrorMessage((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handlePlayUnifiedTrack(
    trk: OwnifyUnifiedTrack,
    preferredSourceRefId?: string
  ): Promise<void> {
    setBusy(true);
    setErrorMessage(null);
    try {
      const resolved = await api.resolvePlayback(trk.id, preferredSourceRefId);
      const url = resolved.relayUrl || resolved.streamUrl;
      if (!url) {
        setErrorMessage('No direct stream URL available for this track.');
        return;
      }
      const primaryRef = trk.sources.find((s) => s.id === resolved.sourceRefId) ?? trk.sources[0];
      onPlayRemoteTrack?.({
        id: trk.id,
        name: primaryRef?.fileName || trk.title,
        mimeType: primaryRef?.mimeType || 'audio/mpeg',
        size: primaryRef?.size || 0,
        folderPath: primaryRef?.folderPath,
        streamUrl: url,
      });
      onClose();
    } catch (err) {
      setErrorMessage((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function ensureCurrentDeviceRegistered(existingDevices: OwnifyDevice[]): Promise<string> {
    const stored = getStoredDeviceId();
    if (stored && existingDevices.some((d) => d.id === stored && !d.revokedAt)) {
      return stored;
    }
    const platform = navigator.platform || 'web';
    const created = await api.registerDevice({
      name: deviceName.trim() || (isAppInstalled ? 'Ownify PWA' : 'Ownify Web Browser'),
      platform,
      kind: isAppInstalled ? 'mobile-pwa' : 'web',
      capabilities: ['local-browser', 'http-range', 'webrtc-client'],
    });
    setStoredDeviceId(created.device.id);
    return created.device.id;
  }

  async function handlePublishCurrentTracks(): Promise<void> {
    if (!user) return;
    if (loadedTracks.length === 0) {
      setErrorMessage('Load a local folder or Google Drive library on this device first.');
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const deviceId = await ensureCurrentDeviceRegistered(devices);
      const srcListRes = await api.listManagedSources();
      const existingSources = srcListRes.sources;

      // Group loaded tracks by their logical source (local session vs remote cloud source)
      const groups = new Map<
        string,
        {
          provider: string;
          label: string;
          legacySourceId?: string;
          rootRef: string;
          tracks: LoadedTrackSummary[];
        }
      >();

      for (const t of loadedTracks) {
        const isLocal = Boolean(t.localSessionId);
        const groupKey = isLocal
          ? `local:${t.localSessionId}`
          : `remote:${t.trackSourceId ?? 'cloud'}`;
        const matchedSource = loadedSources.find((s) =>
          isLocal ? s.id === t.localSessionId : s.id === t.trackSourceId
        );
        if (!groups.has(groupKey)) {
          groups.set(groupKey, {
            provider: isLocal ? 'local-browser' : 'google-drive',
            label: matchedSource?.label ?? (isLocal ? 'Local Folder' : 'Cloud Library'),
            legacySourceId: !isLocal ? t.trackSourceId : undefined,
            rootRef: `${deviceId}:${groupKey}`,
            tracks: [],
          });
        }
        groups.get(groupKey)!.tracks.push(t);
      }

      let totalAdded = 0;
      let totalUpdated = 0;
      let totalLinked = 0;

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

        // Batch metadata uploads (max 500 per request) — audio bytes NEVER leave the device!
        const payloadTracks = group.tracks.map((t) => ({
          externalFileId: t.remoteFileId || t.providerFileId,
          name: t.name,
          size: t.size,
          mimeType: t.mimeType,
          folderPath: t.folderPath,
          sourceDeviceId: deviceId,
        }));
        for (let i = 0; i < payloadTracks.length; i += 200) {
          const chunk = payloadTracks.slice(i, i + 200);
          const scanRes = await api.scanManagedSource(
            targetSource.id,
            chunk,
            i + 200 >= payloadTracks.length
          );
          totalAdded += scanRes.added;
          totalUpdated += scanRes.updated;
          totalLinked += scanRes.linkedDuplicates;
        }
      }

      await refreshAccountState();
      setStatusMessage(
        `Synced ${loadedTracks.length} track metadata entries (${totalAdded} added, ${totalUpdated} updated, ${totalLinked} linked). Audio files stayed on their original storage.`
      );
    } catch (err) {
      setErrorMessage((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncNow(): Promise<void> {
    if (!user) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const deviceId = await ensureCurrentDeviceRegistered(devices);
      const now = Date.now();
      const res = await api.pushSync({
        since: syncCursor,
        playlists: playlists.map((p) => ({
          id: p.id.startsWith('pl_') ? p.id : undefined,
          name: p.name,
          trackIds: p.trackIds,
          updatedAt: now,
        })),
        favourites: likedTrackIds.map((trackId) => ({
          trackId,
          liked: true,
          updatedAt: now,
        })),
        history: recentTrackIds.slice(0, 15).map((trackId) => ({
          trackId,
          deviceId,
        })),
      });
      setStoredSyncCursor(res.cursor);
      setSyncCursor(res.cursor);
      setDevices(res.devices);
      setSources(res.sources);
      setStatusMessage(
        `Synced metadata (cursor #${res.cursor}, ${res.applied ?? 0} applied, ${res.conflictsSkipped ?? 0} skipped). Audio files stay in original storage.`
      );
    } catch (err) {
      setErrorMessage((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleClearSyncedLibrary(): Promise<void> {
    if (!user) return;
    const confirmed = window.confirm(
      'Clear all synced songs, sources, and revoked devices from your Ownify library? Your original files on disk and Google Drive will NOT be deleted.'
    );
    if (!confirmed) return;
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await api.clearLibrary({
        includeHistory: true,
        includeRevokedDevices: true,
      });
      resetAutoSyncState();
      setUnifiedTracks([]);
      setUnifiedTotal(0);
      setSources([]);
      setLibrarySourceFilter('');
      onClearLibrary?.();
      await refreshAccountState();
      setStatusMessage(
        `Cleared ${res.clearedTracks} synced track(s) and ${res.clearedSources} source(s). You can now start fresh.`
      );
    } catch (err) {
      setErrorMessage((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleDisconnectSource(sourceId: string): Promise<void> {
    setBusy(true);
    setErrorMessage(null);
    try {
      await api.disconnectManagedSource(sourceId);
      setStatusMessage('Source disconnected from unified library.');
      await refreshAccountState();
    } catch (err) {
      setErrorMessage((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!open) return null;

  const badgeColor = (status: string) => {
    if (status === 'available' || status === 'online' || status === 'connected') return '#d8f36a';
    if (status === 'remote') return '#7ec8ff';
    if (status === 'syncing' || status === 'reconnecting') return '#f5c451';
    return '#9ea39a';
  };

  return (
    <div
      className="modal-backdrop"
      style={{ zIndex: 1200 }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="ownify-eco-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
    >
      <div
        className="modal source-modal"
        style={{ maxWidth: 600, width: '94vw', maxHeight: '86vh', overflowY: 'auto' }}
      >
        <div className="modal-header">
          <div>
            <h3 id="ownify-eco-title" style={{ margin: 0 }}>
              Ownify · One Account. Every Sound.
            </h3>
            <p style={{ margin: '4px 0 0', fontSize: 12, color: '#9ea39a' }}>
              Your music stays where it belongs. Ownify unifies identity, metadata, and playback.
            </p>
          </div>
          <button type="button" className="modal-close" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        <div
          style={{
            display: 'flex',
            gap: 8,
            padding: '0 20px 12px',
            borderBottom: '1px solid rgba(255,255,255,0.08)',
            flexWrap: 'wrap',
          }}
        >
          {(
            [
              ['account', 'Account', 'fa-user'],
              ['library', 'Library', 'fa-compact-disc'],
              ['devices', 'Devices', 'fa-laptop'],
              ['sources', 'Sources', 'fa-cloud'],
              ['settings', 'Settings', 'fa-gear'],
            ] as Array<[EcosystemTab, string, string]>
          ).map(([key, label, icon]) => (
            <button
              key={key}
              type="button"
              onClick={() => {
                setTab(key);
                setErrorMessage(null);
              }}
              style={{
                padding: '6px 12px',
                borderRadius: 999,
                fontSize: 12,
                fontWeight: 600,
                background: tab === key ? '#d8f36a' : 'rgba(255,255,255,0.06)',
                color: tab === key ? '#11110f' : '#f7f3ec',
              }}
            >
              <i className={`fa-solid ${icon}`} style={{ marginRight: 6 }} aria-hidden="true" />
              {label}
            </button>
          ))}
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {statusMessage && (
            <p style={{ margin: 0, fontSize: 12, color: '#d8f36a' }} role="status">
              {statusMessage}
            </p>
          )}
          {errorMessage && (
            <p style={{ margin: 0, fontSize: 12, color: '#ff7d6e' }} role="alert">
              {errorMessage}
            </p>
          )}

          {tab === 'account' && !user && (
            <form onSubmit={(e) => void handleAuthSubmit(e)} style={{ display: 'grid', gap: 10 }}>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  onClick={() => {
                    setAuthMode('login');
                    setErrorMessage(null);
                    setStatusMessage(null);
                  }}
                  style={{
                    flex: 1,
                    padding: '7px 10px',
                    borderRadius: 8,
                    background: authMode === 'login' ? 'rgba(216,243,106,0.18)' : 'rgba(255,255,255,0.05)',
                    color: authMode === 'login' ? '#d8f36a' : '#ccc',
                    fontSize: 12,
                    fontWeight: 600,
                  }}
                >
                  Sign in
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAuthMode('register');
                    setErrorMessage(null);
                    setStatusMessage(null);
                  }}
                  style={{
                    flex: 1,
                    padding: '7px 10px',
                    borderRadius: 8,
                    background: authMode === 'register' ? 'rgba(216,243,106,0.18)' : 'rgba(255,255,255,0.05)',
                    color: authMode === 'register' ? '#d8f36a' : '#ccc',
                    fontSize: 12,
                    fontWeight: 600,
                  }}
                >
                  Create account
                </button>
              </div>
              {authMode === 'register' && (
                <input
                  className="modal-input"
                  autoComplete="name"
                  placeholder="Display name"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                />
              )}
              <input
                className="modal-input"
                type="email"
                autoComplete="email"
                required
                placeholder="Email address"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
              <input
                className="modal-input"
                type="password"
                autoComplete={authMode === 'register' ? 'new-password' : 'current-password'}
                required
                minLength={8}
                placeholder="Password (min. 8 characters)"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <button className="modal-btn-create" type="submit" disabled={busy}>
                {busy ? 'Please wait…' : authMode === 'register' ? 'Create Ownify account' : 'Sign in to Ownify'}
              </button>
              <p style={{ margin: 0, fontSize: 11, color: '#9ea39a' }}>
                Ownify accounts are independent of Google Drive. You can keep using local folders or
                Google Drive without creating an account.
              </p>
            </form>
          )}

          {tab === 'account' && user && (
            <div style={{ display: 'grid', gap: 12 }}>
              <div
                style={{
                  padding: 14,
                  borderRadius: 12,
                  background: 'rgba(255,255,255,0.04)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 10,
                }}
              >
                <div>
                  <strong style={{ display: 'block' }}>{user.displayName}</strong>
                  <small style={{ color: '#9ea39a' }}>{user.email}</small>
                </div>
                <span style={{ fontSize: 11, color: '#d8f36a' }}>Revision #{syncCursor}</span>
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="modal-btn-create"
                  disabled={busy}
                  onClick={() => void handlePublishCurrentTracks()}
                >
                  <i className="fa-solid fa-cloud-arrow-up" style={{ marginRight: 6 }} aria-hidden="true" />
                  Sync this device&apos;s songs ({loadedTracks.length})
                </button>
                <button
                  type="button"
                  className="modal-btn-cancel"
                  disabled={busy}
                  onClick={() => void handleSyncNow()}
                >
                  <i className="fa-solid fa-rotate" style={{ marginRight: 6 }} aria-hidden="true" />
                  Sync playlists &amp; likes
                </button>
                <button
                  type="button"
                  className="modal-btn-cancel"
                  disabled={busy}
                  onClick={() => void handleLogout()}
                >
                  Sign out
                </button>
              </div>
            </div>
          )}

          {tab === 'library' && (
            <div style={{ display: 'grid', gap: 12 }}>
              {!user ? (
                <p style={{ margin: 0, fontSize: 13, color: '#9ea39a' }}>
                  Sign in to your Ownify account to view synced songs across all of your devices.
                </p>
              ) : (
                <>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    <button
                      type="button"
                      className="modal-btn-create"
                      disabled={busy}
                      onClick={() => void handlePublishCurrentTracks()}
                    >
                      <i className="fa-solid fa-cloud-arrow-up" style={{ marginRight: 6 }} aria-hidden="true" />
                      Sync this device&apos;s songs ({loadedTracks.length})
                    </button>
                    <button
                      type="button"
                      className="modal-btn-cancel"
                      disabled={busy}
                      onClick={() => void refreshUnifiedLibrary()}
                    >
                      <i className="fa-solid fa-rotate" style={{ marginRight: 6 }} aria-hidden="true" />
                      Refresh
                    </button>
                    <button
                      type="button"
                      className="modal-btn-cancel"
                      style={{ color: '#ff8a7a', borderColor: 'rgba(255,125,110,0.35)' }}
                      disabled={busy || (unifiedTotal === 0 && sources.length === 0)}
                      onClick={() => void handleClearSyncedLibrary()}
                    >
                      <i className="fa-solid fa-trash" style={{ marginRight: 6 }} aria-hidden="true" />
                      Clear all
                    </button>
                  </div>

                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <input
                      className="modal-input"
                      style={{ flex: 1, minWidth: 160 }}
                      placeholder="Search across all devices…"
                      value={libraryQuery}
                      onChange={(e) => {
                        const q = e.target.value;
                        setLibraryQuery(q);
                        void refreshUnifiedLibrary(q, librarySourceFilter);
                      }}
                    />
                    <select
                      className="modal-input"
                      style={{ width: 'auto', minWidth: 150 }}
                      value={librarySourceFilter}
                      onChange={(e) => {
                        const sid = e.target.value;
                        setLibrarySourceFilter(sid);
                        void refreshUnifiedLibrary(libraryQuery, sid);
                      }}
                    >
                      <option value="">All devices &amp; sources</option>
                      {sources.map((src) => {
                        const dev = devices.find((d) => d.id === src.deviceId);
                        return (
                          <option key={src.id} value={src.id}>
                            {src.label} {dev ? `(${dev.name})` : ''}
                          </option>
                        );
                      })}
                    </select>
                  </div>

                  <div style={{ fontSize: 11, color: '#9ea39a' }}>
                    Showing {unifiedTracks.length} of {unifiedTotal} unified tracks. Local browser
                    files on another device appear here as synced metadata; remote audio playback
                    from another computer requires the optional Ownify Desktop Agent on that machine.
                  </div>

                  {unifiedTracks.length === 0 ? (
                    <div
                      style={{
                        padding: 16,
                        borderRadius: 10,
                        background: 'rgba(255,255,255,0.04)',
                        fontSize: 12,
                        color: '#9ea39a',
                      }}
                    >
                      No synced songs yet. On Device 1, load a folder or Google Drive library and
                      click <strong>Sync this device&apos;s songs</strong>, then open this tab on
                      Device 2 and click <strong>Refresh</strong>.
                    </div>
                  ) : (
                    <ul
                      style={{
                        listStyle: 'none',
                        margin: 0,
                        padding: 0,
                        display: 'grid',
                        gap: 6,
                        maxHeight: 340,
                        overflowY: 'auto',
                      }}
                    >
                      {unifiedTracks.map((trk) => {
                        const currentDevId = getStoredDeviceId();
                        // Prefer an online remote-desktop source ref over legacy local-browser refs
                        // when the same song exists in multiple places.
                        const onlineRemoteRef = trk.sources.find((s) => {
                          if (s.provider !== 'remote-desktop') return false;
                          const d = devices.find((dev) => dev.id === s.sourceDeviceId);
                          return Boolean(d && !d.revokedAt && (d.connectedNow || d.status === 'online'));
                        });
                        const cloudRef = trk.sources.find(
                          (s) => s.provider !== 'local-browser' && s.provider !== 'remote-desktop' && s.availability === 'available'
                        );
                        const primaryRef = onlineRemoteRef ?? cloudRef ?? trk.sources[0];
                        const sourceDev = devices.find((d) => d.id === primaryRef?.sourceDeviceId);
                        const isOtherDeviceLocal =
                          primaryRef?.provider === 'local-browser' &&
                          primaryRef.sourceDeviceId &&
                          primaryRef.sourceDeviceId !== currentDevId;
                        const canPlayRemote = Boolean(onlineRemoteRef);
                        const canPlayCloud = Boolean(cloudRef && !onlineRemoteRef);
                        const statusText = isOtherDeviceLocal
                          ? `On ${sourceDev?.name || 'other device'} (metadata)`
                          : canPlayRemote
                            ? `Stream from ${sourceDev?.name || 'PC'}`
                            : availabilityLabel(trk.availability);
                        const statusTint =
                          isOtherDeviceLocal || canPlayRemote
                            ? canPlayRemote
                              ? '#d8f36a'
                              : '#7ec8ff'
                            : badgeColor(trk.availability);
                        return (
                          <li
                            key={trk.id}
                            style={{
                              padding: '9px 11px',
                              borderRadius: 10,
                              background: 'rgba(255,255,255,0.04)',
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              gap: 10,
                            }}
                          >
                            <div style={{ minWidth: 0 }}>
                              <strong
                                style={{
                                  display: 'block',
                                  fontSize: 13,
                                  whiteSpace: 'nowrap',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {trk.title}
                              </strong>
                              <small style={{ color: '#9ea39a', fontSize: 11 }}>
                                {[
                                  trk.artist,
                                  primaryRef?.folderPath,
                                  sourceDev?.name || primaryRef?.provider,
                                  trk.format?.toUpperCase(),
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                                {trk.sources.length > 1 ? ` · ${trk.sources.length} sources` : ''}
                              </small>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                              <span style={{ fontSize: 11, color: statusTint, whiteSpace: 'nowrap' }}>
                                {statusText}
                              </span>
                              {(canPlayRemote || canPlayCloud) && onPlayRemoteTrack && (
                                <button
                                  type="button"
                                  className="modal-btn-create"
                                  style={{ padding: '4px 10px', fontSize: 11 }}
                                  disabled={busy}
                                  onClick={() => void handlePlayUnifiedTrack(trk, primaryRef?.id)}
                                >
                                  <i className="fa-solid fa-play" style={{ marginRight: 4 }} aria-hidden="true" />
                                  Play
                                </button>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </>
              )}
            </div>
          )}

          {tab === 'devices' && (
            <div style={{ display: 'grid', gap: 12 }}>
              {!user ? (
                <p style={{ margin: 0, fontSize: 13, color: '#9ea39a' }}>
                  Sign in to your Ownify account to register devices, monitor desktop agent presence,
                  and revoke device access.
                </p>
              ) : (
                <>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      className="modal-input"
                      style={{ flex: 1 }}
                      value={deviceName}
                      onChange={(e) => setDeviceName(e.target.value)}
                      placeholder="Device name"
                    />
                    <button
                      type="button"
                      className="modal-btn-create"
                      disabled={busy}
                      onClick={() => void handleRegisterCurrentDevice()}
                    >
                      Register device
                    </button>
                  </div>
                  {devices.length === 0 ? (
                    <p style={{ margin: 0, fontSize: 12, color: '#9ea39a' }}>
                      No devices registered yet.
                    </p>
                  ) : (
                    <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 8 }}>
                      {devices.map((dev) => {
                        const effectiveStatus = dev.revokedAt
                          ? 'revoked'
                          : dev.connectedNow
                            ? 'online'
                            : dev.status;
                        return (
                          <li
                            key={dev.id}
                            style={{
                              padding: 10,
                              borderRadius: 10,
                              background: 'rgba(255,255,255,0.04)',
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              gap: 10,
                            }}
                          >
                            <div>
                              <strong style={{ fontSize: 13 }}>{dev.name}</strong>
                              <small style={{ display: 'block', color: '#9ea39a', fontSize: 11 }}>
                                {dev.kind} · {dev.platform} · Last seen {formatRelativeTime(dev.lastSeenAt)}
                              </small>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                              <span style={{ fontSize: 11, color: badgeColor(effectiveStatus) }}>
                                {effectiveStatus}
                              </span>
                              {!dev.revokedAt && (() => {
                                const devSrc = sources.find((s) => s.deviceId === dev.id);
                                return devSrc ? (
                                  <button
                                    type="button"
                                    className="modal-btn-cancel"
                                    style={{ padding: '4px 8px', fontSize: 11 }}
                                    onClick={() => {
                                      setLibrarySourceFilter(devSrc.id);
                                      setTab('library');
                                      void refreshUnifiedLibrary(libraryQuery, devSrc.id);
                                    }}
                                  >
                                    Songs ({devSrc.trackCount})
                                  </button>
                                ) : null;
                              })()}
                              {!dev.revokedAt && (
                                <button
                                  type="button"
                                  className="modal-btn-cancel"
                                  style={{ padding: '4px 8px', fontSize: 11 }}
                                  disabled={busy}
                                  onClick={() => void handleRevokeDevice(dev.id)}
                                >
                                  Revoke
                                </button>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </>
              )}
              {inDesktopApp && (
                <div
                  style={{
                    padding: 12,
                    borderRadius: 10,
                    background: 'rgba(216,243,106,0.1)',
                    border: '1px solid rgba(216,243,106,0.28)',
                    fontSize: 12,
                    color: '#f7f3ec',
                    display: 'grid',
                    gap: 8,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <strong style={{ color: '#d8f36a' }}>
                      <i className="fa-solid fa-desktop" style={{ marginRight: 6 }} aria-hidden="true" />
                      This Computer — Native Streaming
                    </strong>
                    <span
                      style={{
                        fontSize: 11,
                        color: nativeStatus?.stream_connected
                          ? '#d8f36a'
                          : nativeStatus?.stream_running
                            ? '#f5c451'
                            : '#9ea39a',
                      }}
                    >
                      {nativeStatus?.stream_connected
                        ? 'Streaming online'
                        : nativeStatus?.stream_running
                          ? 'Connecting…'
                          : 'Stopped'}
                    </span>
                  </div>
                  <p style={{ margin: 0, fontSize: 11, color: '#c8ccc3' }}>
                    Choose a folder on this computer to stream directly to your phone and other
                    devices — zero PowerShell, zero Node.js required.
                  </p>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <input
                      className="modal-input"
                      style={{ flex: 1, minWidth: 180, padding: '7px 10px', fontSize: 12 }}
                      value={nativeFolderPath}
                      onChange={(e) => setNativeFolderPath(e.target.value)}
                      placeholder="e.g. C:\Users\You\Music"
                    />
                    <button
                      type="button"
                      className="modal-btn-create"
                      style={{ padding: '7px 12px', fontSize: 11, whiteSpace: 'nowrap' }}
                      disabled={busy || !user}
                      onClick={() => void handleNativeAddAndStreamFolder()}
                    >
                      Add &amp; Stream Folder
                    </button>
                  </div>
                  {nativeStatus && nativeStatus.approved_folders.length > 0 && (
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                      {nativeStatus.approved_folders.map((f) => (
                        <span
                          key={f.id}
                          style={{
                            fontSize: 11,
                            padding: '3px 8px',
                            borderRadius: 999,
                            background: 'rgba(255,255,255,0.08)',
                          }}
                        >
                          {f.label}
                        </span>
                      ))}
                      <span style={{ fontSize: 11, color: '#9ea39a' }}>
                        · {nativeStatus.last_synced_count} tracks synced
                      </span>
                    </div>
                  )}
                  {nativeStatus?.device_id && (
                    <div style={{ display: 'flex', gap: 8 }}>
                      {nativeStatus.stream_running ? (
                        <button
                          type="button"
                          className="modal-btn-cancel"
                          style={{ padding: '4px 10px', fontSize: 11 }}
                          onClick={() => {
                            void nativeStopStream().then(() => nativeGetStatus()).then((s) => s && setNativeStatus(s));
                          }}
                        >
                          Stop streaming
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="modal-btn-cancel"
                          style={{ padding: '4px 10px', fontSize: 11 }}
                          onClick={() => {
                            void nativeStartStream().then(() => nativeGetStatus()).then((s) => s && setNativeStatus(s));
                          }}
                        >
                          Resume streaming
                        </button>
                      )}
                    </div>
                  )}
                  {nativeStatus?.last_error && (
                    <small style={{ color: '#ff7d6e' }}>{nativeStatus.last_error}</small>
                  )}
                </div>
              )}

              <div
                style={{
                  padding: 12,
                  borderRadius: 10,
                  background: 'rgba(216,243,106,0.08)',
                  border: '1px solid rgba(216,243,106,0.2)',
                  fontSize: 12,
                  color: '#f7f3ec',
                  display: 'grid',
                  gap: 8,
                }}
              >
                <strong style={{ color: '#d8f36a' }}>
                  <i className="fa-solid fa-download" style={{ marginRight: 6 }} aria-hidden="true" />
                  Ownify Desktop App (No PowerShell needed)
                </strong>
                <p style={{ margin: 0, fontSize: 11, color: '#c8ccc3' }}>
                  Install Ownify Desktop on your PC/Mac, sign in with this same email &amp; password,
                  and pick your music folder in a normal window. Songs auto-sync and stream peer-to-peer
                  via WebRTC (with TURN relay fallback).
                </p>
                <a
                  href="https://github.com/nVn90/drive-music-player/actions/workflows/desktop-agent.yml"
                  target="_blank"
                  rel="noreferrer"
                  className="modal-btn-create"
                  style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, textDecoration: 'none', width: 'fit-content', fontSize: 11, padding: '7px 12px' }}
                >
                  <i className="fa-brands fa-github" aria-hidden="true" />
                  Download Desktop Builds (Windows / macOS / Linux)
                </a>
                <details style={{ marginTop: 4 }}>
                  <summary style={{ cursor: 'pointer', fontSize: 11, color: '#9ea39a' }}>
                    Advanced: Manual CLI agent (optional)
                  </summary>
                  <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
                    {user && (
                      <div style={{ display: 'flex', gap: 8 }}>
                        <input
                          className="modal-input"
                          style={{ flex: 1, padding: '7px 10px', fontSize: 12 }}
                          value={agentName}
                          onChange={(e) => setAgentName(e.target.value)}
                          placeholder="PC name (e.g. Home PC)"
                        />
                        <button
                          type="button"
                          className="modal-btn-cancel"
                          style={{ padding: '7px 12px', fontSize: 11, whiteSpace: 'nowrap' }}
                          disabled={busy}
                          onClick={() => void handleCreateDesktopAgent()}
                        >
                          Generate command
                        </button>
                      </div>
                    )}
                    {agentSetup && (
                      <pre
                        style={{
                          margin: 0,
                          padding: 10,
                          borderRadius: 8,
                          background: '#0d0f0b',
                          color: '#d8f36a',
                          fontSize: 10,
                          overflowX: 'auto',
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-all',
                        }}
                      >
                        {`$env:OWNIFY_SERVER_URL="${window.location.origin}"; $env:OWNIFY_DEVICE_TOKEN="${agentSetup.deviceToken}"; $env:OWNIFY_SESSION_TOKEN="${agentSetup.sessionToken}"; $env:OWNIFY_SOURCE_ID="${agentSetup.sourceId}"; node desktop-agent/agent.mjs "D:\\Path\\To\\Music"`}
                      </pre>
                    )}
                  </div>
                </details>
              </div>
            </div>
          )}

          {tab === 'sources' && (
            <div style={{ display: 'grid', gap: 12 }}>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="modal-btn-create"
                  onClick={() => {
                    onClose();
                    onAddLocalSource();
                  }}
                >
                  <i className="fa-solid fa-folder-plus" style={{ marginRight: 6 }} aria-hidden="true" />
                  Add local folder
                </button>
                <button
                  type="button"
                  className="modal-btn-cancel"
                  onClick={() => {
                    onClose();
                    onConnectDrive();
                  }}
                >
                  <i className="fa-brands fa-google-drive" style={{ marginRight: 6 }} aria-hidden="true" />
                  {hasGoogleAuth ? 'Manage Google Drive' : 'Connect Google Drive'}
                </button>
              </div>

              <div style={{ fontSize: 12, color: '#9ea39a' }}>
                Active on this device ({loadedSources.length}):
              </div>
              <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 6 }}>
                {loadedSources.map((src) => (
                  <li
                    key={src.id}
                    style={{
                      padding: 10,
                      borderRadius: 10,
                      background: 'rgba(255,255,255,0.04)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                    }}
                  >
                    <div>
                      <strong style={{ fontSize: 13 }}>{src.label}</strong>
                      <small style={{ display: 'block', color: '#9ea39a', fontSize: 11 }}>
                        {src.kind === 'local' ? 'Local storage (this device)' : 'Cloud source'} · {src.trackCount} songs
                      </small>
                    </div>
                    <span style={{ fontSize: 11, color: '#d8f36a' }}>Available</span>
                  </li>
                ))}
                {hasGoogleAuth && (
                  <li
                    style={{
                      padding: 10,
                      borderRadius: 10,
                      background: 'rgba(255,255,255,0.04)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                    }}
                  >
                    <div>
                      <strong style={{ fontSize: 13 }}>Google Drive</strong>
                      <small style={{ display: 'block', color: '#9ea39a', fontSize: 11 }}>
                        {googleEmail || 'Connected account'}
                      </small>
                    </div>
                    <span style={{ fontSize: 11, color: '#d8f36a' }}>Connected</span>
                  </li>
                )}
              </ul>

              {user && (sources.length > 0 || connections.length > 0) && (
                <>
                  <div style={{ fontSize: 12, color: '#9ea39a' }}>Synced account sources:</div>
                  <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 6 }}>
                    {sources.map((src) => (
                      <li
                        key={src.id}
                        style={{
                          padding: 10,
                          borderRadius: 10,
                          background: 'rgba(255,255,255,0.04)',
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: 8,
                        }}
                      >
                        <div>
                          <strong style={{ fontSize: 13 }}>{src.label}</strong>
                          <small style={{ display: 'block', color: '#9ea39a', fontSize: 11 }}>
                            {src.provider} · {src.trackCount} tracks · Synced {formatRelativeTime(src.lastSyncedAt)}
                          </small>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span style={{ fontSize: 11, color: badgeColor(src.availability) }}>
                            {availabilityLabel(src.availability)}
                          </span>
                          <button
                            type="button"
                            className="modal-btn-cancel"
                            style={{ padding: '4px 8px', fontSize: 11 }}
                            disabled={busy}
                            onClick={() => void handleDisconnectSource(src.id)}
                          >
                            Disconnect
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </div>
          )}

          {tab === 'settings' && (
            <div style={{ display: 'grid', gap: 12, fontSize: 13 }}>
              <div
                style={{
                  padding: 12,
                  borderRadius: 10,
                  background: 'rgba(255,255,255,0.04)',
                }}
              >
                <strong>Storage philosophy</strong>
                <p style={{ margin: '4px 0 0', fontSize: 12, color: '#9ea39a' }}>
                  Ownify never permanently uploads or hosts your original audio files. Server-side
                  disk audio caching is disabled by default; only metadata, playlists, favourites,
                  and device state are synchronized.
                </p>
              </div>
              <div
                style={{
                  padding: 12,
                  borderRadius: 10,
                  background: 'rgba(255,255,255,0.04)',
                }}
              >
                <strong>PWA &amp; Offline Playback</strong>
                <p style={{ margin: '4px 0 0', fontSize: 12, color: '#9ea39a' }}>
                  Status: {isAppInstalled ? 'Installed standalone app' : 'Running in browser'} · Local
                  folders continue working offline without signing into Ownify.
                </p>
              </div>
              {user && (
                <div
                  style={{
                    padding: 12,
                    borderRadius: 10,
                    background: 'rgba(255,125,110,0.08)',
                    border: '1px solid rgba(255,125,110,0.25)',
                    display: 'grid',
                    gap: 8,
                  }}
                >
                  <strong style={{ color: '#ff8a7a' }}>Start over / Clear library</strong>
                  <p style={{ margin: 0, fontSize: 12, color: '#c8ccc3' }}>
                    Removes all synced tracks, old/stale sources, and revoked devices from your
                    Ownify account so you can re-add folders cleanly. Original files on your PC and
                    Google Drive are never deleted.
                  </p>
                  <button
                    type="button"
                    className="modal-btn-cancel"
                    style={{
                      width: 'fit-content',
                      color: '#ff8a7a',
                      borderColor: 'rgba(255,125,110,0.4)',
                    }}
                    disabled={busy}
                    onClick={() => void handleClearSyncedLibrary()}
                  >
                    <i className="fa-solid fa-trash" style={{ marginRight: 6 }} aria-hidden="true" />
                    Clear synced library
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
