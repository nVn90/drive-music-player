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
  type OwnifyUser,
} from '../services/ownifyApi';
import { availabilityLabel } from '../providers/musicSource';

export type EcosystemTab = 'account' | 'devices' | 'sources' | 'settings';

interface LocalSourceSummary {
  id: string;
  kind: 'local' | 'remote';
  label: string;
  trackCount: number;
}

interface OwnifyEcosystemDrawerProps {
  open: boolean;
  initialTab: EcosystemTab;
  apiBase: string;
  isAppInstalled: boolean;
  hasGoogleAuth: boolean;
  googleEmail?: string;
  loadedSources: LocalSourceSummary[];
  playlists: Array<{ id: string; name: string; trackIds: string[] }>;
  likedTrackIds: string[];
  recentTrackIds: string[];
  onClose: () => void;
  onConnectDrive: () => void;
  onAddLocalSource: () => void;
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
  playlists,
  likedTrackIds,
  recentTrackIds,
  onClose,
  onConnectDrive,
  onAddLocalSource,
  onUserChange,
}: OwnifyEcosystemDrawerProps) {
  const api = useMemo(() => createOwnifyApi(apiBase), [apiBase]);
  const [tab, setTab] = useState<EcosystemTab>(initialTab);
  const [user, setUser] = useState<OwnifyUser | null>(null);
  const [devices, setDevices] = useState<OwnifyDevice[]>([]);
  const [sources, setSources] = useState<OwnifySourceRecord[]>([]);
  const [connections, setConnections] = useState<OwnifyConnection[]>([]);
  const [syncCursor, setSyncCursor] = useState<number>(() => getStoredSyncCursor());
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [deviceName, setDeviceName] = useState(() =>
    isAppInstalled ? 'Ownify PWA' : 'Ownify Web Browser'
  );
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab, open]);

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

  async function refreshAccountState(): Promise<void> {
    try {
      const me = await api.me();
      setUser(me.user);
      setConnections(me.connections);
      setSyncCursor(me.syncCursor);
      onUserChange?.(me.user);
      const [devRes, srcRes] = await Promise.all([api.listDevices(), api.listManagedSources()]);
      setDevices(devRes.devices);
      setSources(srcRes.sources);
      setConnections(srcRes.connections);
    } catch {
      setStoredOwnifyToken(null);
      setUser(null);
      onUserChange?.(null);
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

  async function handleSyncNow(): Promise<void> {
    if (!user) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const deviceId = getStoredDeviceId() ?? undefined;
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
                  onClick={() => void handleSyncNow()}
                >
                  <i className="fa-solid fa-rotate" style={{ marginRight: 6 }} aria-hidden="true" />
                  Sync library metadata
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
              <div
                style={{
                  padding: 10,
                  borderRadius: 10,
                  background: 'rgba(126,200,255,0.08)',
                  fontSize: 12,
                  color: '#c9e6ff',
                }}
              >
                <strong>Optional Desktop Agent (Remote Local Music)</strong>
                <p style={{ margin: '4px 0 0', fontSize: 11 }}>
                  Browser PWAs cannot persistently serve local files to other devices. Run the optional
                  Ownify Desktop Agent (<code>desktop-agent/</code>) on your computer to stream approved
                  local folders over WebRTC (with TURN relay fallback) when that computer is online.
                </p>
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
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
