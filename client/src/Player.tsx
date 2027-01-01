import { useEffect, useMemo, useRef, useState } from "react";
import {
  Routes,
  Route,
  Navigate,
  Link,
  useNavigate,
  useLocation,
} from "react-router-dom";
import {
  extractLocalTrackMetadata,
  isLocalFileReadable,
  listSavedLocalLibraries,
  LocalPermissionError,
  openLocalDirectoryPicker,
  openLocalFileList,
  removeSavedLocalLibrary,
  resolveAudioMimeType,
  restoreSavedLocalLibrary,
  supportsDirectoryPicker,
  type ExtractedLocalMetadata,
  type LocalLibrarySession,
  type SavedLocalLibraryMeta,
} from "./offlineLocalLibrary";
import { convertAudioBufferToPlayableWav } from "./audioFallback";
import {
  clearCachedLastTrack,
  getCachedLastTrack,
  MAX_LAST_TRACK_BYTES,
  saveCachedLastTrack,
} from "./lastTrackCache";
import {
  OwnifyEcosystemDrawer,
  type EcosystemTab,
} from "./components/OwnifyEcosystemDrawer";
import {
  createOwnifyApi,
  getStoredOwnifyToken,
} from "./services/ownifyApi";
import {
  autoSyncCollections,
  autoSyncDeviceTracks,
  resetAutoSyncState,
} from "./services/autoSync";
import { RemoteStreamClient } from "./services/remoteStreamClient";

// __API_BASE__ is injected at build time by Vite (see vite.config.ts).
// In development the Vite proxy forwards /api → http://localhost:4000.
// In production nginx proxies /api → the server container.
const API_BASE: string =
  typeof __API_BASE__ !== "undefined" ? __API_BASE__ : "/api";

const CONNECTION_HISTORY_KEY = "cloudsound.connection-history";
const MAX_CONNECTIONS = 5;
const PENDING_AUTH_LINK_KEY = "cloudsound.pending-auth-link";
const PENDING_AUTH_APPEND_KEY = "cloudsound.pending-auth-append";
const ALL_DRIVE_SENTINEL = "drive://all";
const LIKED_TRACKS_KEY = "cloudsound.liked-tracks";
const PLAYLISTS_KEY = "cloudsound.playlists";
const TRACK_ORDERS_KEY = "cloudsound.track-orders";
const REMOVED_AUTO_LIBS_KEY = "cloudsound.removed-auto-libs";
const CUSTOM_LIB_NAMES_KEY = "cloudsound.custom-lib-names";
const AUTO_LIBS_ORDER_KEY = "cloudsound.auto-libs-order";
const ACTIVE_SOURCE_KEY = "cloudsound.active-source";
const ACTIVE_SOURCES_KEY = "cloudsound.active-sources";
const LAST_SOURCE_ID_KEY = "cloudsound.last-source-id";
const LAST_CACHED_TRACK_KEY = "cloudsound.last-cached-track";
const LAST_PLAYBACK_STATE_KEY = "cloudsound.last-playback-state";
const USER_PROFILE_KEY = "cloudsound.user-profile";
const REFRESH_TOKEN_KEY = "cloudsound.refresh-token";
const VOLUME_KEY = "cloudsound.volume";
const SHOW_BANNER_KEY = "cloudsound.show-banner";
const RECENT_TRACKS_KEY = "ownify.recent-tracks";
const DEFAULT_VOLUME = 0.2;
const PLAYBACK_SAVE_INTERVAL_MS = 2000;

interface PersistedSourceRef {
  kind: "local" | "remote";
  key: string;
  sourceId?: string;
}

function isLocalSourceKey(key: string): boolean {
  return key.startsWith("local-fsa:") || key.startsWith("local-idb");
}

function readPersistedSources(): PersistedSourceRef[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(ACTIVE_SOURCES_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        const seen = new Set<string>();
        const cleaned: PersistedSourceRef[] = [];
        for (const item of parsed) {
          if (!item || typeof item !== "object") continue;
          const ref = item as Partial<PersistedSourceRef>;
          if (typeof ref.key !== "string" || !ref.key.trim()) continue;
          const key = ref.key.trim();
          if (seen.has(key)) continue;
          seen.add(key);
          const kind: "local" | "remote" =
            ref.kind === "local" || isLocalSourceKey(key) ? "local" : "remote";
          cleaned.push({
            kind,
            key,
            sourceId:
              kind === "remote" && typeof ref.sourceId === "string" && ref.sourceId
                ? ref.sourceId
                : undefined,
          });
        }
        if (cleaned.length > 0) return cleaned;
      }
    }
  } catch {
    // fall back to legacy single-source keys
  }
  const legacyActive = localStorage.getItem(ACTIVE_SOURCE_KEY);
  if (!legacyActive) return [];
  const kind: "local" | "remote" = isLocalSourceKey(legacyActive)
    ? "local"
    : "remote";
  const legacySourceId =
    kind === "remote"
      ? localStorage.getItem(LAST_SOURCE_ID_KEY) ?? undefined
      : undefined;
  return [{ kind, key: legacyActive, sourceId: legacySourceId }];
}

function writePersistedSourceRefs(refs: PersistedSourceRef[]): void {
  if (typeof window === "undefined") return;
  const seen = new Set<string>();
  const deduped: PersistedSourceRef[] = [];
  for (const ref of refs) {
    if (!ref.key || seen.has(ref.key)) continue;
    seen.add(ref.key);
    deduped.push(ref);
  }
  try {
    if (deduped.length === 0) {
      localStorage.removeItem(ACTIVE_SOURCES_KEY);
      localStorage.removeItem(ACTIVE_SOURCE_KEY);
      localStorage.removeItem(LAST_SOURCE_ID_KEY);
      return;
    }
    localStorage.setItem(ACTIVE_SOURCES_KEY, JSON.stringify(deduped));
    localStorage.setItem(ACTIVE_SOURCE_KEY, deduped[0].key);
    const firstRemote = deduped.find((r) => r.kind === "remote" && r.sourceId);
    if (firstRemote?.sourceId) {
      localStorage.setItem(LAST_SOURCE_ID_KEY, firstRemote.sourceId);
    } else {
      localStorage.removeItem(LAST_SOURCE_ID_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

function writePersistedSources(entries: LoadedSourceEntry[]): void {
  writePersistedSourceRefs(
    entries.map((entry) => ({
      kind: entry.kind,
      key: entry.key || entry.id,
      sourceId: entry.kind === "remote" ? entry.id : undefined,
    })),
  );
}

function clearPersistedSources(): void {
  writePersistedSourceRefs([]);
}

function removePersistedSourceByKey(targetKey: string): void {
  const next = readPersistedSources().filter((r) => r.key !== targetKey);
  writePersistedSourceRefs(next);
}

interface PersistedPlaybackState {
  sourceKey: string;
  trackId: string;
  remoteFileId?: string;
  name?: string;
  position: number;
  duration?: number;
  selectedView?: string;
  selectedSubfolder?: string;
  shuffle?: boolean;
  repeatMode?: RepeatMode;
  savedAt: number;
}

function readPersistedPlaybackState(): PersistedPlaybackState | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(LAST_PLAYBACK_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedPlaybackState>;
    if (
      !parsed ||
      typeof parsed.sourceKey !== "string" ||
      typeof parsed.trackId !== "string" ||
      !parsed.trackId
    ) {
      return null;
    }
    const position =
      typeof parsed.position === "number" &&
      Number.isFinite(parsed.position) &&
      parsed.position >= 0
        ? parsed.position
        : 0;
    const duration =
      typeof parsed.duration === "number" &&
      Number.isFinite(parsed.duration) &&
      parsed.duration > 0
        ? parsed.duration
        : undefined;
    const repeatMode: RepeatMode | undefined =
      parsed.repeatMode === "none" ||
      parsed.repeatMode === "all" ||
      parsed.repeatMode === "one"
        ? parsed.repeatMode
        : undefined;
    return {
      sourceKey: parsed.sourceKey,
      trackId: parsed.trackId,
      remoteFileId:
        typeof parsed.remoteFileId === "string"
          ? parsed.remoteFileId
          : undefined,
      name: typeof parsed.name === "string" ? parsed.name : undefined,
      position,
      duration,
      selectedView:
        typeof parsed.selectedView === "string"
          ? parsed.selectedView
          : undefined,
      selectedSubfolder:
        typeof parsed.selectedSubfolder === "string"
          ? parsed.selectedSubfolder
          : undefined,
      shuffle:
        typeof parsed.shuffle === "boolean" ? parsed.shuffle : undefined,
      repeatMode,
      savedAt: typeof parsed.savedAt === "number" ? parsed.savedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

function writePersistedPlaybackState(state: PersistedPlaybackState): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(LAST_PLAYBACK_STATE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage errors (private mode / quota)
  }
}

function detectIosDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  return (
    /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

// ─── Domain types ────────────────────────────────────────────────────────────

interface Track {
  providerFileId: string;
  /** Original file identifier inside the provider/session when merged across multiple folders. */
  remoteFileId?: string;
  /** Source id on the backend when multiple server/cloud sources are merged. */
  trackSourceId?: string;
  /** Local offline session id when one or more local folders are merged. */
  localSessionId?: string;
  /** Ownify unified track id when synced from a remote Desktop Agent PC. */
  remoteUnifiedTrackId?: string;
  /** SourceFileRef id bound to the remote Desktop Agent PC. */
  remoteSourceRefId?: string;
  /** Friendly display name of the owning remote Desktop Agent PC. */
  remoteDeviceName?: string;
  name: string;
  size: number;
  mimeType: string;
  /** Slash-separated subfolder path, e.g. "Rock/2024". Empty string for root-level files. */
  folderPath?: string;
}

interface LoadedSourceEntry {
  id: string;
  kind: "local" | "remote";
  label: string;
  key: string;
  trackCount: number;
  isFileOnly?: boolean;
}

interface Metadata {
  title?: string;
  artist?: string;
  album?: string;
  genre?: string[];
  year?: number;
  codec?: string;
  lossless?: boolean;
  sampleRate?: number;
  bitsPerSample?: number;
  bitrate?: number;
  numberOfChannels?: number;
  hasArt?: boolean;
  artUrl?: string;
}

interface Playlist {
  id: string;
  name: string;
  trackIds: string[];
}

interface Connection {
  url: string;
  connectedAt: number;
}

interface TrackOrders {
  [sourceKey: string]: string[];
}

type SortMode = "custom" | "name-asc" | "name-desc";
type RepeatMode = "none" | "all" | "one";

// ─── Component ───────────────────────────────────────────────────────────────

export default function Player() {
  const navigate = useNavigate();
  const location = useLocation();
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [tracks, setTracks] = useState<Track[]>([]);
  const [current, setCurrent] = useState<Track | null>(null);
  const [linkInput, setLinkInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState<number>(() => {
    try {
      const saved = localStorage.getItem(VOLUME_KEY);
      if (saved !== null) {
        const parsed = Number(saved);
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
          return parsed;
        }
      }
    } catch {
      // ignore storage errors
    }
    return detectIosDevice() ? 1 : DEFAULT_VOLUME;
  });
  const [isMuted, setIsMuted] = useState(false);
  const [showBanner, setShowBanner] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(SHOW_BANNER_KEY);
      if (saved === "true") return true;
      if (saved === "false") return false;
    } catch {
      // ignore storage errors
    }
    if (typeof window !== "undefined") {
      return window.innerWidth > 760 && window.innerHeight > 540;
    }
    return true;
  });
  const [playbackRate, setPlaybackRate] = useState(1);
  const [decodingStatus, setDecodingStatus] = useState<string | null>(null);
  const [showNowPlayingRail, setShowNowPlayingRail] = useState(true);
  const [showMobileQueue, setShowMobileQueue] = useState(false);
  const [likedTrackIds, setLikedTrackIds] = useState<string[]>(() => {
    try {
      return JSON.parse(
        localStorage.getItem(LIKED_TRACKS_KEY) ?? "[]",
      ) as string[];
    } catch {
      return [];
    }
  });
  const [playlists, setPlaylists] = useState<Playlist[]>(() => {
    try {
      return JSON.parse(
        localStorage.getItem(PLAYLISTS_KEY) ?? "[]",
      ) as Playlist[];
    } catch {
      return [];
    }
  });
  const [selectedView, setSelectedView] = useState("all");
  const [selectedSubfolder, setSelectedSubfolder] = useState("");
  const [showFolderBar, setShowFolderBar] = useState(false);
  const [shuffle, setShuffle] = useState<boolean>(
    () => readPersistedPlaybackState()?.shuffle ?? false,
  );
  const [repeatMode, setRepeatMode] = useState<RepeatMode>(
    () => readPersistedPlaybackState()?.repeatMode ?? "none",
  );
  const [sortMode, setSortMode] = useState<SortMode>("custom");
  const [sourceKey, setSourceKey] = useState<string>(() => {
    return localStorage.getItem(ACTIVE_SOURCE_KEY) || "";
  });
  const [isInitializing, setIsInitializing] = useState(true);
  const [localSession, setLocalSession] = useState<LocalLibrarySession | null>(
    null,
  );
  const [savedLocalLibraries, setSavedLocalLibraries] = useState<
    SavedLocalLibraryMeta[]
  >([]);
  const [localPermissionPrompt, setLocalPermissionPrompt] = useState<{
    id: string;
    label: string;
  } | null>(null);
  const [isLoadingLocal, setIsLoadingLocal] = useState(false);
  const [localNotice, setLocalNotice] = useState<string | null>(null);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== "undefined" ? navigator.onLine : true,
  );
  const [userProfile, setUserProfile] = useState<{
    name?: string;
    email?: string;
    picture?: string;
  } | null>(() => {
    try {
      return JSON.parse(localStorage.getItem(USER_PROFILE_KEY) ?? "null");
    } catch {
      return null;
    }
  });

  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const filesInputRef = useRef<HTMLInputElement | null>(null);
  const localPickAppendRef = useRef(false);
  const localSessionsRef = useRef<Map<string, LocalLibrarySession>>(new Map());
  const tracksRef = useRef<Track[]>([]);
  const loadedSourcesRef = useRef<LoadedSourceEntry[]>([]);
  const [loadedSources, setLoadedSources] = useState<LoadedSourceEntry[]>([]);
  const [showAddSourceModal, setShowAddSourceModal] = useState(false);
  const pendingRemoteStreamRef = useRef<string | null>(null);
  const remoteClientRef = useRef<RemoteStreamClient | null>(null);
  const ownifyApi = useMemo(() => createOwnifyApi(API_BASE), []);
  const [remotePcTrackCount, setRemotePcTrackCount] = useState(0);
  const [showEcosystemDrawer, setShowEcosystemDrawer] = useState(false);
  const [ecosystemTab, setEcosystemTab] = useState<EcosystemTab>("account");
  const [recentTrackIds, setRecentTrackIds] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(RECENT_TRACKS_KEY) ?? "[]");
      return Array.isArray(saved) ? saved.filter((id) => typeof id === "string") : [];
    } catch {
      return [];
    }
  });
  const [insidePathInput, setInsidePathInput] = useState("");
  const [isAddingSource, setIsAddingSource] = useState(false);
  const [addSourceError, setAddSourceError] = useState<string | null>(null);
  const activeAudioUrlRef = useRef<string | null>(null);
  const playbackAttemptRef = useRef(0);
  const fallbackAttemptedForRef = useRef<string | null>(null);
  const localReloadAttemptedForRef = useRef<string | null>(null);
  const lastPlaybackFailureRef = useRef<string | null>(null);
  const fallbackPromiseRef = useRef<{
    fileId: string;
    promise: Promise<boolean>;
  } | null>(null);
  const fsArtistWrapRef = useRef<HTMLParagraphElement | null>(null);
  const fsArtistTextRef = useRef<HTMLSpanElement | null>(null);
  const [fsArtistMarquee, setFsArtistMarquee] = useState<{
    active: boolean;
    distance: number;
    duration: number;
  }>({ active: false, distance: 0, duration: 8 });
  const localMetadataCacheRef = useRef<Map<string, ExtractedLocalMetadata>>(
    new Map(),
  );
  const [trackListContainer, setTrackListContainer] =
    useState<HTMLDivElement | null>(null);
  const [listViewportHeight, setListViewportHeight] = useState(480);
  const [listViewportWidth, setListViewportWidth] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 1024,
  );
  const [windowHeight, setWindowHeight] = useState(() =>
    typeof window !== "undefined" ? window.innerHeight : 800,
  );
  const [listScrollTop, setListScrollTop] = useState(0);
  const [deferredInstallPrompt, setDeferredInstallPrompt] = useState<{
    prompt: () => Promise<void>;
    userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
  } | null>(null);
  const [isAppInstalled, setIsAppInstalled] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return (
      window.matchMedia?.("(display-mode: standalone)").matches === true ||
      Boolean((navigator as Navigator & { standalone?: boolean }).standalone)
    );
  });
  const [showIosInstallTip, setShowIosInstallTip] = useState(false);

  const touchStartRef = useRef<{
    x: number;
    y: number;
    time: number;
    isRange: boolean;
  } | null>(null);
  const lastArtTapRef = useRef(0);

  function captureTouchStart(e: React.TouchEvent): void {
    const touch = e.touches[0];
    if (!touch) return;
    const target = e.target as HTMLElement | null;
    const isRange =
      target?.tagName === "INPUT" &&
      (target as HTMLInputElement).type === "range";
    touchStartRef.current = {
      x: touch.clientX,
      y: touch.clientY,
      time: Date.now(),
      isRange,
    };
  }

  function readTouchDelta(
    e: React.TouchEvent,
  ): { dx: number; dy: number; startX: number; isRange: boolean } | null {
    const start = touchStartRef.current;
    const touch = e.changedTouches[0];
    touchStartRef.current = null;
    if (!start || !touch) return null;
    return {
      dx: touch.clientX - start.x,
      dy: touch.clientY - start.y,
      startX: start.x,
      isRange: start.isRange,
    };
  }

  const isIosBrowser = useMemo(() => detectIosDevice(), []);

  async function handleInstallApp(): Promise<void> {
    if (deferredInstallPrompt) {
      await deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      if (choice.outcome === "accepted") {
        setDeferredInstallPrompt(null);
        setIsAppInstalled(true);
      }
      return;
    }
    if (isIosBrowser && !isAppInstalled) {
      setShowIosInstallTip((prev) => !prev);
    }
  }

  async function refreshSavedLocalLibraries(): Promise<void> {
    const libs = await listSavedLocalLibraries();
    setSavedLocalLibraries(libs);
  }

  function revokeObjectUrlSoon(url: string | null): void {
    if (!url) return;
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function clearLocalObjectUrls(): void {
    if (activeAudioUrlRef.current) {
      URL.revokeObjectURL(activeAudioUrlRef.current);
      activeAudioUrlRef.current = null;
    }
    for (const meta of localMetadataCacheRef.current.values()) {
      if (meta.artUrl) URL.revokeObjectURL(meta.artUrl);
    }
    localMetadataCacheRef.current.clear();
  }

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    const onBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      setDeferredInstallPrompt(
        event as unknown as {
          prompt: () => Promise<void>;
          userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
        },
      );
    };
    const onAppInstalled = () => {
      setDeferredInstallPrompt(null);
      setIsAppInstalled(true);
      setShowIosInstallTip(false);
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("beforeinstallprompt", onBeforeInstallPrompt);
    window.addEventListener("appinstalled", onAppInstalled);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("beforeinstallprompt", onBeforeInstallPrompt);
      window.removeEventListener("appinstalled", onAppInstalled);
      clearLocalObjectUrls();
    };
  }, []);

  useEffect(() => {
    const onResize = () => {
      setListViewportWidth(window.innerWidth);
      setWindowHeight(window.innerHeight);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    if (!trackListContainer) return;
    const measure = () => {
      const rect = trackListContainer.getBoundingClientRect();
      if (rect.height > 0) setListViewportHeight(rect.height);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(trackListContainer);
    return () => observer.disconnect();
  }, [trackListContainer]);

  useEffect(() => {
    if (skipNextSubfolderResetRef.current) {
      skipNextSubfolderResetRef.current = false;
      return;
    }
    setSelectedSubfolder("");
  }, [selectedView]);

  useEffect(() => {
    void refreshSavedLocalLibraries();
    const savedSources = readPersistedSources();
    const savedRefreshToken =
      localStorage.getItem(REFRESH_TOKEN_KEY) ?? undefined;
    if (savedSources.length === 0) {
      setIsInitializing(false);
      return;
    }

    const restoreAll = async (): Promise<void> => {
      let restoredCount = 0;
      let primaryKey = "";
      let primarySourceId: string | null = null;
      let firstRemoteFailed = false;

      for (const ref of savedSources) {
        const shouldAppend = restoredCount > 0;
        if (ref.kind === "local" || isLocalSourceKey(ref.key)) {
          try {
            const session = await restoreSavedLocalLibrary(ref.key, false);
            activateLocalSession(session, shouldAppend, {
              skipPersist: true,
              skipRestorePlayback: true,
            });
            if (!primaryKey) {
              primaryKey = session.id;
              primarySourceId = session.id;
            }
            restoredCount += 1;
          } catch (err: unknown) {
            if (err instanceof LocalPermissionError) {
              setLocalPermissionPrompt({
                id: err.libraryId,
                label: err.label,
              });
            } else {
              removePersistedSourceByKey(ref.key);
            }
          }
          continue;
        }

        const restoreFullRemote = async (): Promise<boolean> =>
          addSource({
            url: ref.key === ALL_DRIVE_SENTINEL ? undefined : ref.key,
            shareUrl: ref.key === ALL_DRIVE_SENTINEL ? undefined : ref.key,
            folderId: ref.key,
            refreshToken: savedRefreshToken,
            append: shouldAppend,
            skipPersist: true,
            skipRestorePlayback: true,
          });

        let ok = false;
        if (ref.sourceId) {
          try {
            const res = await fetch(
              `${API_BASE}/sources/${encodeURIComponent(ref.sourceId)}/tracks`,
            );
            if (res.ok) {
              const data = (await res.json()) as { tracks?: Track[] };
              const rawTracks = data.tracks ?? [];
              const label = deriveSourceLabel(ref.key);
              const taggedTracks: Track[] = rawTracks.map((t) => ({
                ...t,
                remoteFileId: t.providerFileId,
                trackSourceId: ref.sourceId,
              }));
              const entry: LoadedSourceEntry = {
                id: ref.sourceId,
                kind: "remote",
                label,
                key: ref.key,
                trackCount: taggedTracks.length,
              };
              if (!shouldAppend) {
                setSourceId(ref.sourceId);
                setSourceKey(ref.key);
                setSourceAuthenticated(Boolean(savedRefreshToken));
              }
              mergeSourceIntoLibrary(taggedTracks, entry, shouldAppend);
              if (!primaryKey) {
                primaryKey = ref.key;
                primarySourceId = ref.sourceId;
              }
              ok = true;
            }
          } catch {
            ok = false;
          }
        }
        if (!ok) {
          ok = await restoreFullRemote();
          if (ok && !primaryKey) {
            primaryKey = ref.key;
            primarySourceId =
              loadedSourcesRef.current[0]?.id ?? primarySourceId;
          } else if (!ok && restoredCount === 0) {
            firstRemoteFailed = true;
          }
        }
        if (ok) {
          restoredCount += 1;
        }
      }

      if (restoredCount > 0) {
        const resolvedPrimaryKey =
          primaryKey ||
          loadedSourcesRef.current[0]?.key ||
          savedSources[0].key;
        if (primarySourceId && !sourceId) {
          setSourceId(primarySourceId);
        }
        setSourceKey(resolvedPrimaryKey);
        writePersistedSources(loadedSourcesRef.current);
        syncSavedTrackOrder(tracksRef.current, resolvedPrimaryKey);
        if (
          !restorePlaybackStateForLibrary(
            tracksRef.current,
            resolvedPrimaryKey,
          ) &&
          !currentRef.current &&
          !firstRemoteFailed
        ) {
          setSelectedView("all");
          setSelectedSubfolder("");
        }
      }
    };

    const p = restoreAll().finally(() => {
      setIsInitializing(false);
    });
    initPromiseRef.current = p;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [trackOrders, setTrackOrders] = useState<TrackOrders>(() => {
    try {
      return JSON.parse(
        localStorage.getItem(TRACK_ORDERS_KEY) ?? "{}",
      ) as TrackOrders;
    } catch {
      return {};
    }
  });
  const [removedAutoLibs, setRemovedAutoLibs] = useState<string[]>(() => {
    try {
      return JSON.parse(
        localStorage.getItem(REMOVED_AUTO_LIBS_KEY) ?? "[]",
      ) as string[];
    } catch {
      return [];
    }
  });
  const [openSidebarOptionsId, setOpenSidebarOptionsId] = useState<
    string | null
  >(null);
  const [reorderMode, setReorderMode] = useState(false);
  const [sidebarDragKey, setSidebarDragKey] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [customLibNames, setCustomLibNames] = useState<Record<string, string>>(
    () => {
      try {
        return JSON.parse(
          localStorage.getItem(CUSTOM_LIB_NAMES_KEY) ?? "{}",
        ) as Record<string, string>;
      } catch {
        return {};
      }
    },
  );
  const [autoLibsOrder, setAutoLibsOrder] = useState<string[]>(() => {
    try {
      return JSON.parse(
        localStorage.getItem(AUTO_LIBS_ORDER_KEY) ?? "[]",
      ) as string[];
    } catch {
      return [];
    }
  });
  const [pendingAutoOrder, setPendingAutoOrder] = useState<string[]>([]);
  const [pendingPlaylists, setPendingPlaylists] = useState<Playlist[]>([]);
  const [trackReorderMode, setTrackReorderMode] = useState(false);
  const [trackOrderSnapshot, setTrackOrderSnapshot] = useState<string[]>([]);
  const [draggedTrackId, setDraggedTrackId] = useState<string | null>(null);
  const [dropTargetTrackId, setDropTargetTrackId] = useState<string | null>(
    null,
  );
  const pointerDragState = useRef<{
    pointerId: number;
    trackId: string;
    targetId: string | null;
  } | null>(null);
  const [isPlayerMaximized, setIsPlayerMaximized] = useState(false);
  const [isPlayerMinimized, setIsPlayerMinimized] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [sourceAuthenticated, setSourceAuthenticated] = useState(false);
  const [authFolderId, setAuthFolderId] = useState("");
  const [pendingAuthLink, setPendingAuthLink] = useState("");
  const [driveSheetMode, setDriveSheetMode] = useState<
    "closed" | "choose" | "link"
  >("closed");
  const [driveSheetLink, setDriveSheetLink] = useState("");
  const [driveSheetAppend, setDriveSheetAppend] = useState(false);
  const [driveSheetError, setDriveSheetError] = useState<string | null>(null);
  const [showOtherProviders, setShowOtherProviders] = useState(false);
  const [isScanningDrive, setIsScanningDrive] = useState(false);
  const [isResyncing, setIsResyncing] = useState(false);
  const [showRevokeModal, setShowRevokeModal] = useState(false);
  const [isRevokingGoogle, setIsRevokingGoogle] = useState(false);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [connectionHistory, setConnectionHistory] = useState<Connection[]>(
    () => {
      try {
        const saved = JSON.parse(
          localStorage.getItem(CONNECTION_HISTORY_KEY) ?? "[]",
        ) as unknown;
        return Array.isArray(saved) ? (saved as Connection[]) : [];
      } catch {
        return [];
      }
    },
  );
  // ── Modal & popover state ──────────────────────────────────────────────────
  const [showPlaylistModal, setShowPlaylistModal] = useState(false);
  const [newPlaylistName, setNewPlaylistName] = useState("");
  /** When the modal is opened from a track's popover, we stash the track here
   *  so we can auto-add it to the new playlist on creation. */
  const [modalPendingTrack, setModalPendingTrack] = useState<Track | null>(
    null,
  );
  /** providerFileId of the track whose playlist popover is currently open. */
  const [openPopoverTrackId, setOpenPopoverTrackId] = useState<string | null>(
    null,
  );
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [currentMetadata, setCurrentMetadata] = useState<Metadata | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const lastTrackAbortRef = useRef<AbortController | null>(null);
  const lastTrackTimerRef = useRef<number | null>(null);
  const lastCachedKeyRef = useRef<string | null>(
    typeof window !== "undefined"
      ? localStorage.getItem(LAST_CACHED_TRACK_KEY)
      : null,
  );
  const audioCtxRef = useRef<AudioContext | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const mediaSourceNodeRef = useRef<MediaElementAudioSourceNode | null>(null);
  const pausedPositionRef = useRef<number>(0);
  const pendingSeekRef = useRef<number | null>(null);
  const pendingRestoreRef = useRef<PersistedPlaybackState | null>(
    readPersistedPlaybackState(),
  );
  const skipNextSubfolderResetRef = useRef(false);
  const currentRef = useRef<Track | null>(null);
  const currentTimeRef = useRef<number>(0);
  const durationRef = useRef<number>(0);
  const sourceKeyRef = useRef<string>(sourceKey);
  const selectedViewRef = useRef<string>(selectedView);
  const selectedSubfolderRef = useRef<string>(selectedSubfolder);
  const shuffleRef = useRef<boolean>(shuffle);
  const repeatModeRef = useRef<RepeatMode>(repeatMode);
  const playlistsRef = useRef<Playlist[]>(playlists);
  const removedAutoLibsRef = useRef<string[]>(removedAutoLibs);
  const initPromiseRef = useRef<Promise<void> | null>(null);
  const lastPlaybackSaveTsRef = useRef<number>(0);

  currentRef.current = current;
  currentTimeRef.current = currentTime;
  durationRef.current = duration;
  sourceKeyRef.current = sourceKey;
  selectedViewRef.current = selectedView;
  selectedSubfolderRef.current = selectedSubfolder;
  shuffleRef.current = shuffle;
  repeatModeRef.current = repeatMode;
  playlistsRef.current = playlists;
  removedAutoLibsRef.current = removedAutoLibs;

  function clearPersistedPlaybackState(): void {
    pendingRestoreRef.current = null;
    if (typeof window === "undefined") return;
    try {
      localStorage.removeItem(LAST_PLAYBACK_STATE_KEY);
    } catch {
      // ignore storage errors
    }
  }

  function persistPlaybackState(overrides?: {
    track?: Track | null;
    sourceKey?: string;
    position?: number;
    duration?: number;
    selectedView?: string;
    selectedSubfolder?: string;
    shuffle?: boolean;
    repeatMode?: RepeatMode;
  }): void {
    const track =
      overrides && "track" in overrides ? overrides.track : currentRef.current;
    if (!track) return;
    if (pendingRestoreRef.current && !(overrides && "track" in overrides)) {
      return;
    }
    const activeKey =
      overrides?.sourceKey ||
      sourceKeyRef.current ||
      localStorage.getItem(ACTIVE_SOURCE_KEY) ||
      "";
    if (!activeKey) return;

    const audio = audioRef.current;
    const rawPos =
      typeof overrides?.position === "number"
        ? overrides.position
        : audio && audio.src && audio.readyState > 0 && Number.isFinite(audio.currentTime)
          ? audio.currentTime
          : pausedPositionRef.current || currentTimeRef.current;
    const position = Number.isFinite(rawPos) && rawPos >= 0 ? rawPos : 0;

    const rawDur =
      typeof overrides?.duration === "number"
        ? overrides.duration
        : durationRef.current > 0
          ? durationRef.current
          : audio && Number.isFinite(audio.duration) && audio.duration > 0
            ? audio.duration
            : 0;
    const savedDuration = rawDur > 0 ? rawDur : undefined;

    writePersistedPlaybackState({
      sourceKey: activeKey,
      trackId: track.providerFileId,
      remoteFileId: getTrackRemoteFileId(track) || undefined,
      name: track.name,
      position,
      duration: savedDuration,
      selectedView: overrides?.selectedView ?? selectedViewRef.current,
      selectedSubfolder:
        overrides?.selectedSubfolder ?? selectedSubfolderRef.current,
      shuffle: overrides?.shuffle ?? shuffleRef.current,
      repeatMode: overrides?.repeatMode ?? repeatModeRef.current,
      savedAt: Date.now(),
    });
    lastPlaybackSaveTsRef.current = Date.now();
  }

  function restorePlaybackStateForLibrary(
    nextTracks: Track[],
    activeKey: string,
  ): boolean {
    const saved = pendingRestoreRef.current;
    if (!saved) return false;
    if (saved.sourceKey !== activeKey) {
      clearPersistedPlaybackState();
      return false;
    }

    const matched =
      nextTracks.find((t) => t.providerFileId === saved.trackId) ??
      (saved.remoteFileId
        ? nextTracks.find((t) => getTrackRemoteFileId(t) === saved.remoteFileId)
        : undefined) ??
      (saved.name ? nextTracks.find((t) => t.name === saved.name) : undefined);

    if (!matched) {
      pendingRestoreRef.current = null;
      return false;
    }

    const savedView = saved.selectedView;
    const viewIsValid =
      savedView === "all" ||
      savedView === "liked" ||
      (typeof savedView === "string" &&
        playlistsRef.current.some((p) => p.id === savedView));
    if (viewIsValid && savedView) {
      if (savedView !== selectedViewRef.current && saved.selectedSubfolder) {
        skipNextSubfolderResetRef.current = true;
      }
      setSelectedView(savedView);
      setSelectedSubfolder(saved.selectedSubfolder ?? "");
    } else {
      setSelectedView("all");
      setSelectedSubfolder("");
    }
    if (typeof saved.shuffle === "boolean") setShuffle(saved.shuffle);
    if (saved.repeatMode) setRepeatMode(saved.repeatMode);

    const savedDuration =
      saved.duration && saved.duration > 0 ? saved.duration : 0;
    let restoredPosition = saved.position > 0 ? saved.position : 0;
    if (savedDuration > 0 && restoredPosition >= Math.max(0, savedDuration - 1)) {
      restoredPosition = 0;
    }

    currentRef.current = matched;
    currentTimeRef.current = restoredPosition;
    durationRef.current = savedDuration;
    pausedPositionRef.current = restoredPosition;
    pendingSeekRef.current = restoredPosition > 0 ? restoredPosition : null;
    setCurrent(matched);
    setIsPlaying(false);
    setCurrentTime(restoredPosition);
    setDuration(savedDuration);
    pendingRestoreRef.current = null;
    return true;
  }

  function applyPendingSeek(
    audio: HTMLAudioElement,
    isFinalAttempt: boolean,
  ): void {
    if (pendingSeekRef.current === null) return;
    const rawTarget = pendingSeekRef.current;
    const nextDuration = audio.duration;
    const target =
      Number.isFinite(nextDuration) && nextDuration > 0
        ? Math.min(rawTarget, Math.max(0, nextDuration - 0.1))
        : rawTarget;
    if (target <= 0) {
      pendingSeekRef.current = null;
      return;
    }
    try {
      audio.currentTime = Math.max(0, target);
      if (isFinalAttempt || Math.abs(audio.currentTime - target) < 1.5) {
        pendingSeekRef.current = null;
      }
    } catch {
      if (isFinalAttempt) {
        pendingSeekRef.current = null;
      }
    }
  }

  // On iOS Safari/PWA, HTMLMediaElement.volume is read-only (always 1.0).
  // Routing audio through a Web Audio GainNode gives real software volume control.
  function ensureIosAudioGraph(
    targetVolume = volume,
    targetMuted = isMuted,
  ): void {
    if (!isIosBrowser || !audioRef.current) return;
    try {
      const nav = navigator as Navigator & {
        audioSession?: { type?: string };
      };
      if (nav.audioSession && nav.audioSession.type !== "playback") {
        nav.audioSession.type = "playback";
      }
    } catch {
      // ignore unsupported audioSession
    }
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as Window & { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtx) return;

      if (!audioCtxRef.current) {
        audioCtxRef.current = new AudioCtx();
      }
      const ctx = audioCtxRef.current;

      if (!mediaSourceNodeRef.current) {
        mediaSourceNodeRef.current = ctx.createMediaElementSource(
          audioRef.current,
        );
        const gain = ctx.createGain();
        gain.gain.value = targetMuted ? 0 : targetVolume;
        mediaSourceNodeRef.current.connect(gain);
        gain.connect(ctx.destination);
        gainNodeRef.current = gain;
      }

      if (ctx.state === "suspended" || (ctx.state as string) === "interrupted") {
        void ctx.resume().catch(() => {});
      }
    } catch (err) {
      console.warn("Could not initialize iOS Web Audio gain node:", err);
    }
  }

  function applyOutputVolume(nextVolume: number, nextMuted: boolean): void {
    const effectiveVolume = nextMuted ? 0 : nextVolume;
    if (audioRef.current) {
      audioRef.current.muted = nextMuted;
      if (!gainNodeRef.current) {
        audioRef.current.volume = effectiveVolume;
      } else {
        audioRef.current.volume = 1;
      }
    }
    if (gainNodeRef.current) {
      gainNodeRef.current.gain.value = effectiveVolume;
    }
  }

  function toggleBanner(): void {
    setShowBanner((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(SHOW_BANNER_KEY, String(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }

  function cancelPendingLastTrackCache(): void {
    if (lastTrackTimerRef.current !== null) {
      window.clearTimeout(lastTrackTimerRef.current);
      lastTrackTimerRef.current = null;
    }
    if (lastTrackAbortRef.current) {
      lastTrackAbortRef.current.abort();
      lastTrackAbortRef.current = null;
    }
  }

  function scheduleLastTrackCache(
    track: Track,
    cacheKey: string,
    url: string,
    attempt: number,
  ): void {
    cancelPendingLastTrackCache();
    if (track.size > 0 && track.size > MAX_LAST_TRACK_BYTES) return;
    lastTrackTimerRef.current = window.setTimeout(() => {
      lastTrackTimerRef.current = null;
      if (attempt !== playbackAttemptRef.current) return;
      const controller = new AbortController();
      lastTrackAbortRef.current = controller;
      void fetch(url, { signal: controller.signal })
        .then(async (res) => {
          if (!res.ok) return null;
          const contentLen = Number(res.headers.get("content-length") ?? 0);
          if (contentLen > MAX_LAST_TRACK_BYTES) return null;
          const blob = await res.blob();
          if (
            controller.signal.aborted ||
            attempt !== playbackAttemptRef.current ||
            blob.size === 0 ||
            blob.size > MAX_LAST_TRACK_BYTES
          ) {
            return null;
          }
          const mime = resolveAudioMimeType(
            track.name,
            blob.type || track.mimeType,
          );
          const typedBlob =
            blob.type === mime ? blob : blob.slice(0, blob.size, mime);
          const saved = await saveCachedLastTrack(
            cacheKey,
            track.name,
            mime,
            typedBlob,
          );
          if (saved) {
            lastCachedKeyRef.current = cacheKey;
            try {
              localStorage.setItem(LAST_CACHED_TRACK_KEY, cacheKey);
            } catch {
              // ignore storage errors
            }
          }
          return null;
        })
        .catch(() => {
          // Aborted or offline — safe to ignore
        })
        .finally(() => {
          if (lastTrackAbortRef.current === controller) {
            lastTrackAbortRef.current = null;
          }
        });
    }, 1500);
  }

  useEffect(() => {
    return () => {
      cancelPendingLastTrackCache();
      if (audioCtxRef.current) {
        void audioCtxRef.current.close().catch(() => {});
        audioCtxRef.current = null;
        gainNodeRef.current = null;
        mediaSourceNodeRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const flushPlaybackState = () => {
      if (pendingRestoreRef.current) return;
      persistPlaybackState();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flushPlaybackState();
      }
    };
    window.addEventListener("pagehide", flushPlaybackState);
    window.addEventListener("beforeunload", flushPlaybackState);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", flushPlaybackState);
      window.removeEventListener("beforeunload", flushPlaybackState);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (pendingRestoreRef.current || !currentRef.current) return;
    persistPlaybackState();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedView, selectedSubfolder, shuffle, repeatMode]);

  function getTrackLocalSession(
    track: Track | null | undefined,
  ): LocalLibrarySession | null {
    if (!track) return localSession;
    if (track.localSessionId) {
      return localSessionsRef.current.get(track.localSessionId) ?? null;
    }
    return localSession;
  }

  function getTrackSourceId(track: Track | null | undefined): string | null {
    return track?.trackSourceId ?? sourceId;
  }

  function getTrackRemoteFileId(track: Track | null | undefined): string {
    return track?.remoteFileId ?? track?.providerFileId ?? "";
  }

  useEffect(() => {
    try {
      localStorage.setItem(VOLUME_KEY, String(volume));
    } catch {
      // ignore storage errors
    }
    applyOutputVolume(volume, isMuted);
  }, [volume, isMuted]);

  useEffect(() => {
    const measure = () => {
      const wrap = fsArtistWrapRef.current;
      const text = fsArtistTextRef.current;
      if (!wrap || !text) {
        setFsArtistMarquee({ active: false, distance: 0, duration: 8 });
        return;
      }
      const overflow = Math.ceil(text.scrollWidth - wrap.clientWidth);
      if (overflow > 4) {
        // ~16 px/s readable scroll pace plus start/end pauses
        const duration = Math.max(
          11,
          Math.min(45, Math.round(overflow / 16 + 6)),
        );
        setFsArtistMarquee({ active: true, distance: overflow, duration });
      } else {
        setFsArtistMarquee({ active: false, distance: 0, duration: 8 });
      }
    };

    const rafId = window.requestAnimationFrame(measure);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && fsArtistWrapRef.current) {
      observer = new ResizeObserver(measure);
      observer.observe(fsArtistWrapRef.current);
    }
    window.addEventListener("resize", measure);
    return () => {
      window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [current, currentMetadata, isPlayerMaximized]);

  useEffect(() => {
    setCurrentMetadata(null);
    if (!current || !sourceId) return;
    let cancelled = false;

    const trackLocal = getTrackLocalSession(current);
    const remoteFileId = getTrackRemoteFileId(current);

    if (trackLocal) {
      const cached = localMetadataCacheRef.current.get(current.providerFileId);
      if (cached) {
        setCurrentMetadata(sanitizeMetadata(cached));
        return;
      }
      const loadLocalMeta = async () => {
        try {
          const file = await trackLocal.getFile(remoteFileId);
          if (!file || cancelled) return;
          const meta = await extractLocalTrackMetadata(file);
          if (cancelled) {
            if (meta.artUrl) URL.revokeObjectURL(meta.artUrl);
            return;
          }
          localMetadataCacheRef.current.set(current.providerFileId, meta);
          setCurrentMetadata(sanitizeMetadata(meta));
        } catch (err) {
          console.error("Failed to extract local metadata", err);
        }
      };
      void loadLocalMeta();
      return () => {
        cancelled = true;
      };
    }

    if (current.remoteUnifiedTrackId) {
      setCurrentMetadata(
        sanitizeMetadata({
          title: trackTitleWithoutExt(current.name),
          artist: current.remoteDeviceName
            ? `Streaming from ${current.remoteDeviceName}`
            : "Remote PC",
          format: current.name.split(".").pop()?.toUpperCase(),
        } as Metadata),
      );
      return;
    }

    const trackSid = getTrackSourceId(current);
    if (!trackSid) return;

    const fetchMetadata = async () => {
      try {
        const res = await fetch(
          `${API_BASE}/sources/${trackSid}/metadata/${encodeURIComponent(remoteFileId)}`,
        );
        if (res.ok && !cancelled) {
          const data = await res.json();
          setCurrentMetadata(sanitizeMetadata(data as Metadata));
        }
      } catch (err) {
        console.error("Failed to fetch metadata", err);
      }
    };
    void fetchMetadata();
    return () => {
      cancelled = true;
    };
  }, [current, sourceId, localSession]);

  function skipBy(seconds: number): void {
    const audio = audioRef.current;
    if (!audio || !current) return;
    const maxTime = Number.isFinite(audio.duration)
      ? audio.duration
      : duration || 0;
    const nextTime = Math.max(
      0,
      Math.min(maxTime, (audio.currentTime || currentTime) + seconds),
    );
    if (audio.readyState > 0) {
      try {
        audio.currentTime = nextTime;
      } catch {
        // will be applied when playback loads
      }
    }
    pausedPositionRef.current = nextTime;
    currentTimeRef.current = nextTime;
    if (audio.readyState === 0) {
      pendingSeekRef.current = nextTime;
    }
    setCurrentTime(nextTime);
    persistPlaybackState({ position: nextTime });
  }

  function cyclePlaybackRate(): void {
    const rates = [0.75, 1, 1.25, 1.5];
    const next = rates[(rates.indexOf(playbackRate) + 1) % rates.length] ?? 1;
    setPlaybackRate(next);
    if (audioRef.current) audioRef.current.playbackRate = next;
  }

  function toggleMute(): void {
    const nextMuted = !isMuted;
    const restoredVolume = volume > 0 ? volume : isIosBrowser ? 1 : DEFAULT_VOLUME;
    ensureIosAudioGraph(restoredVolume, nextMuted);
    setIsMuted(nextMuted);
    if (!nextMuted && volume === 0) {
      setVolume(restoredVolume);
    }
    applyOutputVolume(restoredVolume, nextMuted);
  }

  useEffect(() => {
    if (!isPlayerMaximized) setShowMobileQueue(false);
  }, [isPlayerMaximized]);

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate, current]);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      const isEditing =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);

      if (e.key === "Escape" && isPlayerMaximized) {
        setIsPlayerMaximized(false);
        return;
      }
      if (isEditing || !sourceId) return;

      if (e.code === "Space") {
        e.preventDefault();
        togglePlayback();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        skipBy(10);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        skipBy(-10);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const nextVol = Math.min(1, Number((volume + 0.05).toFixed(2)));
        ensureIosAudioGraph(nextVol, false);
        setVolume(nextVol);
        setIsMuted(false);
        applyOutputVolume(nextVol, false);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        const nextVol = Math.max(0, Number((volume - 0.05).toFixed(2)));
        ensureIosAudioGraph(nextVol, nextVol === 0);
        setVolume(nextVol);
        setIsMuted(nextVol === 0);
        applyOutputVolume(nextVol, nextVol === 0);
      } else if (e.key === "m" || e.key === "M") {
        toggleMute();
      } else if (e.key === "n" || e.key === "N") {
        playNext();
      } else if (e.key === "p" || e.key === "P") {
        playPrev();
      } else if ((e.key === "f" || e.key === "F") && current) {
        setIsPlayerMaximized((prev) => !prev);
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  });

  function rememberConnection(link: string | undefined): void {
    if (!link) return;
    setConnectionHistory((prev) => {
      const nextHistory: Connection[] = [
        { url: link, connectedAt: Date.now() },
        ...prev.filter((connection) => connection.url !== link),
      ].slice(0, MAX_CONNECTIONS);
      localStorage.setItem(CONNECTION_HISTORY_KEY, JSON.stringify(nextHistory));
      return nextHistory;
    });
  }

  function persistLiked(nextIds: string[]): void {
    setLikedTrackIds(nextIds);
    localStorage.setItem(LIKED_TRACKS_KEY, JSON.stringify(nextIds));
  }

  function persistPlaylists(nextPlaylists: Playlist[]): void {
    setPlaylists(nextPlaylists);
    localStorage.setItem(PLAYLISTS_KEY, JSON.stringify(nextPlaylists));
  }

  function persistRemovedAutoLibs(next: string[]): void {
    setRemovedAutoLibs(next);
    localStorage.setItem(REMOVED_AUTO_LIBS_KEY, JSON.stringify(next));
  }

  function persistCustomLibNames(names: Record<string, string>): void {
    setCustomLibNames(names);
    localStorage.setItem(CUSTOM_LIB_NAMES_KEY, JSON.stringify(names));
  }

  function persistAutoLibsOrder(order: string[]): void {
    setAutoLibsOrder(order);
    localStorage.setItem(AUTO_LIBS_ORDER_KEY, JSON.stringify(order));
  }

  /** Returns the user-visible display name for an auto-lib key (leaf folder name only). */
  function libDisplayName(libKey: string): string {
    if (libKey === "__misc__") return customLibNames["__misc__"] ?? "Misc";
    if (customLibNames[libKey]) return customLibNames[libKey];
    const parts = libKey.split("/").filter(Boolean);
    return parts[parts.length - 1] ?? libKey;
  }

  function saveTrackOrder(nextOrder: string[], key = sourceKey): void {
    const activeKey =
      key || sourceKey || localStorage.getItem(ACTIVE_SOURCE_KEY) || "default";
    const nextOrders: TrackOrders = { ...trackOrders, [activeKey]: nextOrder };
    setTrackOrders(nextOrders);
    localStorage.setItem(TRACK_ORDERS_KEY, JSON.stringify(nextOrders));
  }

  /** Open the "New Playlist" modal, optionally pre-associating a track. */
  function openPlaylistModal(track: Track | null = null): void {
    setModalPendingTrack(track);
    setNewPlaylistName("");
    setShowPlaylistModal(true);
    setOpenPopoverTrackId(null);
  }

  /** Confirm creation from the modal form. */
  function confirmCreatePlaylist(): void {
    const name = newPlaylistName.trim();
    if (!name) return;
    const initialTrackIds: string[] = [];
    if (modalPendingTrack)
      initialTrackIds.push(modalPendingTrack.providerFileId);
    else if (current) initialTrackIds.push(current.providerFileId);
    const playlist: Playlist = {
      id: crypto.randomUUID(),
      name,
      trackIds: initialTrackIds,
    };
    persistPlaylists([...playlists, playlist]);
    setSelectedView(playlist.id);
    setShowPlaylistModal(false);
    setNewPlaylistName("");
    setModalPendingTrack(null);
  }

  /** Add a specific track to a playlist (used from the per-track popover). */
  function addTrackToPlaylist(track: Track, playlistId: string): void {
    persistPlaylists(
      playlists.map((playlist) =>
        playlist.id === playlistId &&
        !playlist.trackIds.includes(track.providerFileId)
          ? {
              ...playlist,
              trackIds: [...playlist.trackIds, track.providerFileId],
            }
          : playlist,
      ),
    );
    setOpenPopoverTrackId(null);
  }

  /** Remove a specific track from a playlist (used from the per-track popover). */
  function removeTrackFromPlaylist(track: Track, playlistId: string): void {
    persistPlaylists(
      playlists.map((playlist) =>
        playlist.id === playlistId
          ? {
              ...playlist,
              trackIds: playlist.trackIds.filter(
                (id) => id !== track.providerFileId,
              ),
            }
          : playlist,
      ),
    );
    setOpenPopoverTrackId(null);
  }

  function removeFromCurrentList(track: Track): void {
    if (selectedPlaylist) {
      persistPlaylists(
        playlists.map((playlist) =>
          playlist.id === selectedPlaylist.id
            ? {
                ...playlist,
                trackIds: playlist.trackIds.filter(
                  (id) => id !== track.providerFileId,
                ),
              }
            : playlist,
        ),
      );
    } else if (selectedView === "liked") {
      toggleLike(track);
    }
  }

  /** Remove an auto-library from the sidebar (tracks still in All Songs). */
  function removeAutoLibrary(libKey: string): void {
    const next = [...removedAutoLibs, libKey];
    persistRemovedAutoLibs(next);
    if (selectedView === `auto:${libKey}`) setSelectedView("all");
  }

  /** Delete a user-created playlist (tracks still in All Songs). */
  function deletePlaylist(playlistId: string): void {
    persistPlaylists(playlists.filter((p) => p.id !== playlistId));
    if (selectedView === playlistId) setSelectedView("all");
    setOpenSidebarOptionsId(null);
  }

  /** Begin inline rename of a library or playlist. */
  function startRename(id: string, currentName: string): void {
    setRenamingId(id);
    setRenameValue(currentName);
    setOpenSidebarOptionsId(null);
  }

  /** Commit the in-progress rename. */
  function commitRename(): void {
    if (!renamingId) return;
    const trimmed = renameValue.trim();
    if (!trimmed) {
      setRenamingId(null);
      return;
    }
    if (renamingId.startsWith("auto:")) {
      const libKey = renamingId.slice(5);
      persistCustomLibNames({ ...customLibNames, [libKey]: trimmed });
    } else if (renamingId.startsWith("playlist:")) {
      const playlistId = renamingId.slice(9);
      persistPlaylists(
        playlists.map((p) =>
          p.id === playlistId ? { ...p, name: trimmed } : p,
        ),
      );
    }
    setRenamingId(null);
  }

  /** Enter reorder mode — snapshot the current visible order as pending. */
  function enterReorderMode(): void {
    const available = autoLibraries.filter((k) => !removedAutoLibs.includes(k));
    const ordered = autoLibsOrder.filter((k) => available.includes(k));
    const unordered = available.filter((k) => !autoLibsOrder.includes(k));
    setPendingAutoOrder([...ordered, ...unordered]);
    setPendingPlaylists([...playlists]);
    setReorderMode(true);
  }

  /** Persist the pending order and exit reorder mode. */
  function saveReorder(): void {
    persistAutoLibsOrder(pendingAutoOrder);
    persistPlaylists(pendingPlaylists);
    setReorderMode(false);
  }

  function reorderSidebarAutoLib(fromKey: string, toKey: string): void {
    if (fromKey === toKey) return;
    const arr = [...pendingAutoOrder];
    const fi = arr.indexOf(fromKey);
    const ti = arr.indexOf(toKey);
    if (fi < 0 || ti < 0) return;
    arr.splice(fi, 1);
    arr.splice(ti, 0, fromKey);
    setPendingAutoOrder(arr);
  }

  function reorderSidebarPlaylist(fromId: string, toId: string): void {
    if (fromId === toId) return;
    const arr = [...pendingPlaylists];
    const fi = arr.findIndex((p) => p.id === fromId);
    const ti = arr.findIndex((p) => p.id === toId);
    if (fi < 0 || ti < 0) return;
    const [item] = arr.splice(fi, 1);
    arr.splice(ti, 0, item);
    setPendingPlaylists(arr);
  }

  function moveSidebarAutoLib(libKey: string, direction: "up" | "down"): void {
    const arr = [...pendingAutoOrder];
    const idx = arr.indexOf(libKey);
    if (idx < 0) return;
    const targetIdx = direction === "up" ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= arr.length) return;
    arr.splice(idx, 1);
    arr.splice(targetIdx, 0, libKey);
    setPendingAutoOrder(arr);
  }

  function moveSidebarPlaylist(
    playlistId: string,
    direction: "up" | "down",
  ): void {
    const arr = [...pendingPlaylists];
    const idx = arr.findIndex((p) => p.id === playlistId);
    if (idx < 0) return;
    const targetIdx = direction === "up" ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= arr.length) return;
    const [item] = arr.splice(idx, 1);
    arr.splice(targetIdx, 0, item);
    setPendingPlaylists(arr);
  }

  function toggleLike(track: Track | null = current): void {
    if (!track) return;
    const trackId = track.providerFileId;
    const nextIds = likedTrackIds.includes(trackId)
      ? likedTrackIds.filter((id) => id !== trackId)
      : [...likedTrackIds, trackId];
    persistLiked(nextIds);
  }

  interface AddSourcePayload {
    url?: string;
    shareUrl?: string;
    folderId?: string;
    refreshToken?: string;
    append?: boolean;
    skipPersist?: boolean;
    skipRestorePlayback?: boolean;
  }

  function deriveSourceLabel(rawInput: string): string {
    const cleaned = rawInput.trim().replace(/^["']|["']$/g, "");
    if (!cleaned) return "Library";
    if (cleaned === ALL_DRIVE_SENTINEL) return "Google Drive";
    if (/drive\.google\.com/i.test(cleaned)) return "Google Drive";
    if (/1drv\.ms|onedrive\.live\.com|sharepoint\.com/i.test(cleaned)) {
      return "OneDrive";
    }
    if (/mega\.nz/i.test(cleaned)) return "Mega";
    const withoutQuery = cleaned.split(/[?#]/)[0];
    const parts = withoutQuery.split(/[/\\]+/).filter(Boolean);
    if (parts.length > 0) {
      const last = parts[parts.length - 1];
      if (!/^[a-zA-Z]:$/.test(last)) return last;
    }
    return cleaned;
  }

  function prefixFolderPath(
    folderPath: string | undefined,
    prefix: string,
  ): string {
    const cleanPrefix = prefix.trim();
    if (!cleanPrefix) return folderPath ?? "";
    if (!folderPath) return cleanPrefix;
    if (
      folderPath === cleanPrefix ||
      folderPath.startsWith(`${cleanPrefix}/`)
    ) {
      return folderPath;
    }
    return `${cleanPrefix}/${folderPath}`;
  }

  function makeUniqueLibraryLabel(
    desiredLabel: string,
    existingSources: LoadedSourceEntry[],
  ): string {
    const base = desiredLabel.trim() || "Library";
    const used = new Set(existingSources.map((s) => s.label));
    if (!used.has(base)) return base;
    let counter = 2;
    while (used.has(`${base} (${counter})`)) {
      counter += 1;
    }
    return `${base} (${counter})`;
  }

  function mergeSourceIntoLibrary(
    incomingTracks: Track[],
    incomingEntry: LoadedSourceEntry,
    append: boolean,
  ): Track[] {
    const existingForUniqueCheck = append
      ? loadedSourcesRef.current.filter((s) => s.id !== incomingEntry.id)
      : [];
    const resolvedLabel = incomingEntry.isFileOnly
      ? incomingEntry.label
      : makeUniqueLibraryLabel(incomingEntry.label, existingForUniqueCheck);
    const normalizedEntry: LoadedSourceEntry = {
      ...incomingEntry,
      label: resolvedLabel,
    };

    const prepareTrackFolderPath = (
      folderPath: string | undefined,
      isFileOnly: boolean | undefined,
      libLabel: string,
    ): string => {
      if (isFileOnly) return folderPath ?? "";
      return prefixFolderPath(folderPath, libLabel);
    };

    if (!append) {
      const prepared = incomingTracks.map((t) => ({
        ...t,
        folderPath: prepareTrackFolderPath(
          t.folderPath,
          normalizedEntry.isFileOnly,
          normalizedEntry.label,
        ),
      }));
      const nextSources = [normalizedEntry];
      loadedSourcesRef.current = nextSources;
      tracksRef.current = prepared;
      setLoadedSources(nextSources);
      setTracks(prepared);
      return prepared;
    }

    const preservedExisting = tracksRef.current.filter(
      (t) =>
        t.localSessionId !== normalizedEntry.id &&
        t.trackSourceId !== normalizedEntry.id,
    );

    const usedIds = new Set(preservedExisting.map((t) => t.providerFileId));
    const preparedIncoming = incomingTracks.map((t) => {
      const remoteFileId = t.remoteFileId ?? t.providerFileId;
      let providerFileId = t.providerFileId;
      if (usedIds.has(providerFileId)) {
        providerFileId = `${normalizedEntry.id}::${remoteFileId}`;
      }
      usedIds.add(providerFileId);
      return {
        ...t,
        providerFileId,
        remoteFileId,
        folderPath: prepareTrackFolderPath(
          t.folderPath,
          normalizedEntry.isFileOnly,
          normalizedEntry.label,
        ),
      };
    });

    const nextSources = [...existingForUniqueCheck, normalizedEntry];
    const nextTracks = [...preservedExisting, ...preparedIncoming];
    loadedSourcesRef.current = nextSources;
    tracksRef.current = nextTracks;
    setLoadedSources(nextSources);
    setTracks(nextTracks);

    // Ensure folders from newly added/re-added sources are visible in the sidebar Libraries list
    if (removedAutoLibsRef.current.length > 0 && preparedIncoming.length > 0) {
      const incomingLibKeys = new Set(
        preparedIncoming.map((t) => (t.folderPath ? t.folderPath : "__misc__")),
      );
      const nextRemoved = removedAutoLibsRef.current.filter(
        (key) => !incomingLibKeys.has(key),
      );
      if (nextRemoved.length !== removedAutoLibsRef.current.length) {
        removedAutoLibsRef.current = nextRemoved;
        persistRemovedAutoLibs(nextRemoved);
      }
    }
    return nextTracks;
  }

  function syncSavedTrackOrder(
    loadedTracks: Track[],
    connectedKey: string,
  ): void {
    const savedOrder = trackOrders[connectedKey] ?? [];
    const serverOrder = loadedTracks.map((track) => track.providerFileId);
    const validSavedOrder = savedOrder.filter((id) => serverOrder.includes(id));
    const missingTracks = serverOrder.filter(
      (id) => !validSavedOrder.includes(id),
    );
    saveTrackOrder([...validSavedOrder, ...missingTracks], connectedKey);
  }

  function activateLocalSession(
    session: LocalLibrarySession,
    append = false,
    options?: { skipPersist?: boolean; skipRestorePlayback?: boolean },
  ): void {
    const taggedTracks: Track[] = session.tracks.map((t) => ({
      ...t,
      remoteFileId: t.providerFileId,
      localSessionId: session.id,
    }));
    const entry: LoadedSourceEntry = {
      id: session.id,
      kind: "local",
      label: session.label,
      key: session.id,
      trackCount: taggedTracks.length,
      isFileOnly: Boolean(session.isFileOnly),
    };

    if (!append) {
      clearLocalObjectUrls();
      localSessionsRef.current.clear();
      localSessionsRef.current.set(session.id, session);
      setLocalSession(session);
      setSourceId(session.id);
      setSourceKey(session.id);
      setAuthRequired(false);
      setLocalPermissionPrompt(null);
      setError(null);
      setLocalNotice(
        session.persisted
          ? null
          : "Folder loaded for this session (browser storage quota exceeded for offline caching).",
      );
      const nextTracks = mergeSourceIntoLibrary(taggedTracks, entry, false);
      if (!options?.skipPersist) {
        writePersistedSources(loadedSourcesRef.current);
      }
      syncSavedTrackOrder(nextTracks, session.id);
      if (
        !options?.skipRestorePlayback &&
        !restorePlaybackStateForLibrary(nextTracks, session.id)
      ) {
        setCurrent(null);
        setIsPlaying(false);
        setCurrentTime(0);
        setDuration(0);
        pausedPositionRef.current = 0;
        pendingSeekRef.current = null;
        setSelectedView("all");
        setSelectedSubfolder("");
      }
    } else {
      localSessionsRef.current.set(session.id, session);
      if (!localSession) setLocalSession(session);
      if (!sourceId) setSourceId(session.id);
      if (!sourceKey) setSourceKey(session.id);
      setAuthRequired(false);
      setLocalPermissionPrompt(null);
      setError(null);
      setAddSourceError(null);
      setLocalNotice(
        session.persisted
          ? `Added ${taggedTracks.length} songs from "${session.label}".`
          : `Added ${taggedTracks.length} songs from "${session.label}" for this session.`,
      );
      const nextTracks = mergeSourceIntoLibrary(taggedTracks, entry, true);
      if (!options?.skipPersist) {
        writePersistedSources(loadedSourcesRef.current);
        setShowAddSourceModal(false);
      }
      syncSavedTrackOrder(nextTracks, sourceKeyRef.current || session.id);
    }
    void refreshSavedLocalLibraries();
  }

  async function handlePickLocalFolder(append = false): Promise<void> {
    setError(null);
    setAddSourceError(null);
    localPickAppendRef.current = append;
    if (supportsDirectoryPicker()) {
      setIsLoadingLocal(true);
      try {
        const session = await openLocalDirectoryPicker();
        activateLocalSession(session, append);
        return;
      } catch (err: unknown) {
        const domErr = err as { name?: string; message?: string };
        if (domErr?.name === "AbortError") {
          return;
        }
        // If directory picker fails on a device/webview, fall back to input[webkitdirectory]
        if (
          domErr?.name === "SecurityError" ||
          domErr?.name === "NotAllowedError"
        ) {
          folderInputRef.current?.click();
          return;
        }
        const msg = domErr?.message ?? "Failed to open local folder.";
        if (append) setAddSourceError(msg);
        else setError(msg);
        return;
      } finally {
        setIsLoadingLocal(false);
      }
    }
    folderInputRef.current?.click();
  }

  async function handleLocalFilesSelected(
    event: React.ChangeEvent<HTMLInputElement>,
  ): Promise<void> {
    const fileList = event.target.files;
    if (!fileList || fileList.length === 0) return;
    const append = localPickAppendRef.current;
    localPickAppendRef.current = false;
    setError(null);
    setAddSourceError(null);
    setIsLoadingLocal(true);
    try {
      const session = await openLocalFileList(fileList);
      activateLocalSession(session, append);
    } catch (err: unknown) {
      const msg =
        (err as Error).message || "Failed to load selected audio files.";
      if (append) setAddSourceError(msg);
      else setError(msg);
    } finally {
      setIsLoadingLocal(false);
      event.target.value = "";
    }
  }

  async function handleReopenSavedLocal(
    id: string,
    requestPermission = true,
    append = false,
  ): Promise<void> {
    setError(null);
    setAddSourceError(null);
    setIsLoadingLocal(true);
    try {
      const session = await restoreSavedLocalLibrary(id, requestPermission);
      activateLocalSession(session, append);
    } catch (err: unknown) {
      if (err instanceof LocalPermissionError) {
        setLocalPermissionPrompt({ id: err.libraryId, label: err.label });
        if (append) {
          setAddSourceError(
            `Permission needed to open "${err.label}". Try "Add local folder" above.`,
          );
        }
      } else {
        const msg =
          (err as Error).message || "Could not reopen saved local folder.";
        if (append) setAddSourceError(msg);
        else setError(msg);
      }
    } finally {
      setIsLoadingLocal(false);
    }
  }

  async function handleRemoveSavedLocal(id: string): Promise<void> {
    try {
      await removeSavedLocalLibrary(id);
      if (localPermissionPrompt?.id === id) {
        setLocalPermissionPrompt(null);
      }
      removePersistedSourceByKey(id);
      await refreshSavedLocalLibraries();
    } catch (err: unknown) {
      setError(
        (err as Error).message || "Failed to remove saved local folder.",
      );
    }
  }

  function handleRemoveLoadedSource(entryId: string): void {
    if (loadedSourcesRef.current.length <= 1) {
      disconnectLibrary();
      return;
    }
    const nextSources = loadedSourcesRef.current.filter(
      (s) => s.id !== entryId,
    );
    const nextTracks = tracksRef.current.filter(
      (t) => t.localSessionId !== entryId && t.trackSourceId !== entryId,
    );
    localSessionsRef.current.delete(entryId);
    if (
      current &&
      (current.localSessionId === entryId || current.trackSourceId === entryId)
    ) {
      playbackAttemptRef.current += 1;
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.removeAttribute("src");
        audioRef.current.load();
      }
      setCurrent(null);
      setCurrentMetadata(null);
      setIsPlaying(false);
      setCurrentTime(0);
      setDuration(0);
      pausedPositionRef.current = 0;
      pendingSeekRef.current = null;
      clearPersistedPlaybackState();
    }
    const remainingLocal =
      Array.from(localSessionsRef.current.values())[0] ?? null;
    setLocalSession(remainingLocal);
    if (sourceId === entryId) {
      const nextPrimary = nextSources[0];
      setSourceId(nextPrimary ? nextPrimary.id : null);
      if (nextPrimary) {
        setSourceKey(nextPrimary.key);
      }
    }
    loadedSourcesRef.current = nextSources;
    tracksRef.current = nextTracks;
    setLoadedSources(nextSources);
    setTracks(nextTracks);
    writePersistedSources(nextSources);
    syncSavedTrackOrder(nextTracks, nextSources[0]?.key || sourceKey);
  }

  function handleRemoveRecentConnection(url: string): void {
    const nextHistory = connectionHistory.filter(
      (connection) => connection.url !== url,
    );
    setConnectionHistory(nextHistory);
    localStorage.setItem(CONNECTION_HISTORY_KEY, JSON.stringify(nextHistory));
  }

  function handleClearRecentConnections(): void {
    setConnectionHistory([]);
    localStorage.removeItem(CONNECTION_HISTORY_KEY);
  }

  const hasGoogleAuth =
    sourceAuthenticated ||
    Boolean(
      typeof window !== "undefined" && localStorage.getItem(REFRESH_TOKEN_KEY),
    ) ||
    sourceKey === ALL_DRIVE_SENTINEL ||
    /drive\.google\.com/i.test(sourceKey);

  function disconnectLibrary(options?: {
    clearGoogleHistory?: boolean;
    notice?: string;
    skipServerCleanup?: boolean;
  }): void {
    const savedRefreshToken =
      localStorage.getItem(REFRESH_TOKEN_KEY) ?? undefined;
    const currentSourceId = sourceId ?? undefined;
    if (!options?.skipServerCleanup && (savedRefreshToken || currentSourceId)) {
      void fetch(`${API_BASE}/auth/google/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          refreshToken: savedRefreshToken,
          sourceId: currentSourceId,
          revokeToken: false,
        }),
      }).catch(() => {});
    }

    playbackAttemptRef.current += 1;
    fallbackAttemptedForRef.current = null;
    fallbackPromiseRef.current = null;
    pausedPositionRef.current = 0;
    pendingSeekRef.current = null;
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.removeAttribute("src");
      audioRef.current.load();
    }
    if ("mediaSession" in navigator) {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = "none";
    }
    clearLocalObjectUrls();
    cancelPendingLastTrackCache();
    lastCachedKeyRef.current = null;
    localStorage.removeItem(LAST_CACHED_TRACK_KEY);
    clearPersistedPlaybackState();
    void clearCachedLastTrack();
    localSessionsRef.current.clear();
    loadedSourcesRef.current = [];
    tracksRef.current = [];
    clearPersistedSources();
    localStorage.removeItem(REFRESH_TOKEN_KEY);
    localStorage.removeItem(USER_PROFILE_KEY);
    if (options?.clearGoogleHistory) {
      setConnectionHistory((prev) => {
        const next = prev.filter(
          (conn) =>
            conn.url !== ALL_DRIVE_SENTINEL &&
            !/drive\.google\.com/i.test(conn.url),
        );
        localStorage.setItem(CONNECTION_HISTORY_KEY, JSON.stringify(next));
        return next;
      });
    }
    setLocalSession(null);
    setLoadedSources([]);
    setSourceId(null);
    setSourceKey("");
    setSourceAuthenticated(false);
    setAuthRequired(false);
    setTracks([]);
    setCurrent(null);
    setCurrentMetadata(null);
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setIsPlayerMaximized(false);
    setIsPlayerMinimized(false);
    setShowMobileQueue(false);
    setShowAddSourceModal(false);
    setShowRevokeModal(false);
    setMobileSidebarOpen(false);
    setUserProfile(null);
    setLocalNotice(null);
    setError(null);
    setAuthNotice(options?.notice ?? null);
    setSelectedView("all");
    setSelectedSubfolder("");
    setShowFolderBar(false);
    navigate("/login");
  }

  async function handleRevokeGoogleAccess(): Promise<void> {
    if (isRevokingGoogle) return;
    setIsRevokingGoogle(true);
    const savedRefreshToken =
      localStorage.getItem(REFRESH_TOKEN_KEY) ?? undefined;
    const currentSourceId = sourceId ?? undefined;
    let notice = "Signed out and cleared local Google Drive data.";
    try {
      const res = await fetch(`${API_BASE}/auth/google/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          refreshToken: savedRefreshToken,
          sourceId: currentSourceId,
          revokeToken: true,
        }),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          revoked?: boolean;
          alreadyRevoked?: boolean;
        };
        if (data.revoked) {
          notice = data.alreadyRevoked
            ? "Google Drive access was already removed. Signed out cleanly."
            : "Google Drive access revoked and signed out.";
        }
      }
    } catch {
      // Still sign out locally even if offline
      notice =
        "Signed out locally. You can also confirm revocation at myaccount.google.com/permissions.";
    } finally {
      setIsRevokingGoogle(false);
      disconnectLibrary({
        clearGoogleHistory: true,
        notice,
        skipServerCleanup: true,
      });
    }
  }

  async function addSource(payload: AddSourcePayload): Promise<boolean> {
    const append = Boolean(payload.append);
    setError(null);
    setAuthNotice(null);
    if (append) setAddSourceError(null);
    try {
      const res = await fetch(`${API_BASE}/sources`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: payload.url,
          shareUrl: payload.shareUrl,
          folderId: payload.folderId,
          refreshToken: payload.refreshToken,
        }),
      });
      const data = (await res.json()) as {
        sourceId?: string;
        isFileSource?: boolean;
        error?: string;
        code?: string;
        folderId?: string;
      };
      if (!res.ok) {
        const authError = Object.assign(
          new Error(data.error ?? "Unknown error"),
          {
            code: data.code,
            folderId: data.folderId,
          },
        );
        throw authError;
      }
      const nextSourceId = data.sourceId ?? "";
      const tracksRes = await fetch(
        `${API_BASE}/sources/${nextSourceId}/tracks`,
      );
      const tracksData = (await tracksRes.json()) as {
        tracks?: Track[];
        error?: string;
      };
      if (!tracksRes.ok)
        throw new Error(tracksData.error ?? "Failed to load tracks");
      const rawTracks = tracksData.tracks ?? [];
      const connectedSourceKey = payload.url ?? payload.shareUrl ?? payload.folderId ?? "";
      const label = deriveSourceLabel(connectedSourceKey);
      if (
        rawTracks.length === 0 &&
        connectedSourceKey === ALL_DRIVE_SENTINEL
      ) {
        const msg =
          "No supported audio files were found in your Google Drive. You can try connecting a shared folder link instead.";
        if (append) setAddSourceError(msg);
        else setError(msg);
        setDriveSheetError(msg);
        return false;
      }
      const taggedTracks: Track[] = rawTracks.map((t) => ({
        ...t,
        remoteFileId: t.providerFileId,
        trackSourceId: nextSourceId,
      }));
      const entry: LoadedSourceEntry = {
        id: nextSourceId,
        kind: "remote",
        label,
        key: connectedSourceKey || nextSourceId,
        trackCount: taggedTracks.length,
        isFileOnly: Boolean(data.isFileSource),
      };

      if (!append) {
        clearLocalObjectUrls();
        localSessionsRef.current.clear();
        setLocalSession(null);
        setLocalNotice(null);
        setSourceId(nextSourceId || null);
        setSourceKey(connectedSourceKey);
        const nextTracks = mergeSourceIntoLibrary(taggedTracks, entry, false);
        if (!payload.skipPersist) {
          writePersistedSources(loadedSourcesRef.current);
        }
        syncSavedTrackOrder(nextTracks, connectedSourceKey);
        if (
          !payload.skipRestorePlayback &&
          !restorePlaybackStateForLibrary(nextTracks, connectedSourceKey)
        ) {
          setCurrent(null);
          setIsPlaying(false);
          setCurrentTime(0);
          setDuration(0);
          pausedPositionRef.current = 0;
          pendingSeekRef.current = null;
          setSelectedView("all");
          setSelectedSubfolder("");
        }
      } else {
        if (!sourceId) setSourceId(nextSourceId || null);
        if (!sourceKeyRef.current) {
          setSourceKey(connectedSourceKey);
        }
        setLocalNotice(`Added ${taggedTracks.length} songs from "${label}".`);
        const nextTracks = mergeSourceIntoLibrary(taggedTracks, entry, true);
        if (!payload.skipPersist) {
          writePersistedSources(loadedSourcesRef.current);
          setShowAddSourceModal(false);
        }
        syncSavedTrackOrder(
          nextTracks,
          sourceKeyRef.current || connectedSourceKey,
        );
      }

      rememberConnection(payload.url ?? payload.shareUrl ?? payload.folderId);
      if (payload.refreshToken) {
        localStorage.setItem(REFRESH_TOKEN_KEY, payload.refreshToken);
      }
      setSourceAuthenticated(Boolean(payload.refreshToken));
      setAuthRequired(false);
      setDriveSheetMode("closed");
      setDriveSheetError(null);
      return true;
    } catch (err: unknown) {
      const error = err as Error & { code?: string; folderId?: string };
      if (error.code === "NEEDS_AUTH") {
        const link = payload.url ?? payload.shareUrl ?? payload.folderId ?? "";
        setPendingAuthLink(link);
        setAuthFolderId(error.folderId ?? link);
        setAuthRequired(true);
        return false;
      }
      const message = !navigator.onLine
        ? "You are offline. Open a local folder to listen without internet."
        : error.message;
      if (append) setAddSourceError(message);
      else setError(message);
      if (driveSheetMode !== "closed") setDriveSheetError(message);
      return false;
    }
  }

  async function addMultipleSourceInputs(
    rawInput: string,
    append: boolean,
  ): Promise<boolean> {
    const items = rawInput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (items.length === 0) {
      setAddSourceError("Enter at least one local folder path or cloud link.");
      return false;
    }
    setIsAddingSource(true);
    setAddSourceError(null);
    let allOk = true;
    try {
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const ok = await addSource({
          url: item,
          shareUrl: item,
          append: append || i > 0,
        });
        if (!ok) {
          allOk = false;
          break;
        }
      }
    } finally {
      setIsAddingSource(false);
    }
    return allOk;
  }

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const authState = params.get("google_auth");
    if (!authState) return;
    window.history.replaceState({}, document.title, window.location.pathname);
    if (authState === "cancelled") {
      setError("Google sign-in was cancelled.");
      return;
    }
    if (authState === "error") {
      setError(params.get("message") ?? "Google sign-in failed.");
      return;
    }

    const link = sessionStorage.getItem(PENDING_AUTH_LINK_KEY);
    const shouldAppend =
      sessionStorage.getItem(PENDING_AUTH_APPEND_KEY) === "1";
    if (!link) {
      setError(
        "The Google sign-in session expired. Please connect your Google Drive again.",
      );
      return;
    }
    setIsScanningDrive(true);
    setError(null);
    fetch(
      `${API_BASE}/auth/google/session?state=${encodeURIComponent(authState)}`,
    )
      .then(async (res) => {
        const data = (await res.json()) as {
          refreshToken?: string;
          name?: string;
          email?: string;
          picture?: string;
          error?: string;
        };
        if (!res.ok) throw new Error(data.error ?? "Session error");
        return data;
      })
      .then(async ({ refreshToken, name, email, picture }) => {
        sessionStorage.removeItem(PENDING_AUTH_LINK_KEY);
        sessionStorage.removeItem(PENDING_AUTH_APPEND_KEY);
        if (refreshToken) {
          localStorage.setItem(REFRESH_TOKEN_KEY, refreshToken);
        }
        if (name) {
          const profile = { name, email, picture };
          localStorage.setItem(USER_PROFILE_KEY, JSON.stringify(profile));
          setUserProfile(profile);
        }
        if (initPromiseRef.current) {
          await initPromiseRef.current;
        }
        await addSource({
          url: link === ALL_DRIVE_SENTINEL ? undefined : link,
          shareUrl: link === ALL_DRIVE_SENTINEL ? undefined : link,
          folderId: link,
          refreshToken,
          append: shouldAppend,
        });
      })
      .catch((err: Error) => {
        setError(err.message);
      })
      .finally(() => {
        setIsScanningDrive(false);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function fetchFullTrackBuffer(
    track: Track,
  ): Promise<ArrayBuffer | null> {
    const url = streamUrl(track);
    const maxBytes = 150 * 1024 * 1024;
    const chunks: Uint8Array[] = [];
    let offset = 0;
    let totalSize: number | null = track.size > 0 ? track.size : null;

    while (offset < maxBytes) {
      const res = await fetch(url, {
        headers: { Range: `bytes=${offset}-${offset + 1024 * 1024 - 1}` },
      });
      if (!res.ok) return null;
      const chunk = new Uint8Array(await res.arrayBuffer());
      if (chunk.byteLength === 0) break;
      chunks.push(chunk);

      const contentRange = res.headers.get("content-range");
      const rangeMatch = contentRange
        ? /^bytes\s+\d+-(\d+)\/(\d+|\*)$/i.exec(contentRange.trim())
        : null;
      if (rangeMatch && rangeMatch[2] !== "*") {
        totalSize = Number(rangeMatch[2]);
      }

      offset += chunk.byteLength;
      if (res.status === 200) break;
      if (totalSize !== null && offset >= totalSize) break;
    }

    const totalLen = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    if (totalLen === 0) return null;
    const merged = new Uint8Array(totalLen);
    let cursor = 0;
    for (const c of chunks) {
      merged.set(c, cursor);
      cursor += c.byteLength;
    }
    return merged.buffer;
  }

  async function tryAudioFallback(track: Track): Promise<boolean> {
    if (!audioRef.current) return false;
    if (fallbackPromiseRef.current?.fileId === track.providerFileId) {
      return fallbackPromiseRef.current.promise;
    }
    if (fallbackAttemptedForRef.current === track.providerFileId) return false;
    fallbackAttemptedForRef.current = track.providerFileId;
    const attempt = playbackAttemptRef.current;

    const runFallback = async (): Promise<boolean> => {
      try {
        let buffer: ArrayBuffer;
        const trackLocal = getTrackLocalSession(track);
        const remoteId = getTrackRemoteFileId(track);
        const trackSid = getTrackSourceId(track);
        if (trackLocal) {
          let file = await trackLocal.getFile(remoteId);
          if (file && !(await isLocalFileReadable(file))) {
            file = await trackLocal.getFile(remoteId, { fresh: true });
          }
          if (!file || !(await isLocalFileReadable(file))) {
            lastPlaybackFailureRef.current = `Lost access to local file "${track.name}". Please re-select your local files or folder.`;
            return false;
          }
          if (attempt !== playbackAttemptRef.current) return false;
          buffer = await file.arrayBuffer();
        } else if (trackSid) {
          const fullBuffer = await fetchFullTrackBuffer(track);
          if (!fullBuffer || attempt !== playbackAttemptRef.current)
            return false;
          buffer = fullBuffer;
        } else {
          return false;
        }

        if (attempt !== playbackAttemptRef.current) return false;
        const wavBlob = await convertAudioBufferToPlayableWav(buffer, {
          fileName: track.name,
          cacheKey: track.providerFileId,
          onStatus: (msg) => {
            if (attempt === playbackAttemptRef.current) {
              setDecodingStatus(msg);
            }
          },
        });
        if (attempt === playbackAttemptRef.current) {
          setDecodingStatus(null);
        }
        if (
          !wavBlob ||
          attempt !== playbackAttemptRef.current ||
          !audioRef.current
        ) {
          return false;
        }

        const prevUrl = activeAudioUrlRef.current;
        const nextUrl = URL.createObjectURL(wavBlob);
        activeAudioUrlRef.current = nextUrl;
        audioRef.current.src = nextUrl;
        audioRef.current.load();
        revokeObjectUrlSoon(prevUrl);
        await audioRef.current.play();
        setError(null);
        setIsPlaying(true);
        return true;
      } catch (err: unknown) {
        if (attempt === playbackAttemptRef.current) {
          setDecodingStatus(null);
          const trackLocal = getTrackLocalSession(track);
          const domName = (err as { name?: string })?.name;
          if (trackLocal && err instanceof LocalPermissionError) {
            setLocalPermissionPrompt({
              id: trackLocal.id,
              label: trackLocal.label,
            });
            lastPlaybackFailureRef.current = `Permission needed to access "${trackLocal.label}". Re-open the folder to resume playback.`;
          } else if (
            trackLocal &&
            (domName === "NotAllowedError" || domName === "SecurityError")
          ) {
            setLocalPermissionPrompt({
              id: trackLocal.id,
              label: trackLocal.label,
            });
            lastPlaybackFailureRef.current = `Permission needed to access "${trackLocal.label}". Re-open the folder to resume playback.`;
          } else if (
            trackLocal &&
            (domName === "NotReadableError" || domName === "NotFoundError")
          ) {
            lastPlaybackFailureRef.current = `Lost access to local file "${track.name}". Please re-select your local files or folder.`;
          }
        }
        return false;
      } finally {
        if (fallbackPromiseRef.current?.fileId === track.providerFileId) {
          fallbackPromiseRef.current = null;
        }
      }
    };

    const promise = runFallback();
    fallbackPromiseRef.current = { fileId: track.providerFileId, promise };
    return promise;
  }

  async function playTrack(
    track: Track,
    options?: { startTime?: number; forceFresh?: boolean },
  ): Promise<void> {
    setError(null);
    setDecodingStatus(null);
    setCurrent(track);
    setRecentTrackIds((prev) => {
      const next = [
        track.providerFileId,
        ...prev.filter((id) => id !== track.providerFileId),
      ].slice(0, 50);
      try {
        localStorage.setItem(RECENT_TRACKS_KEY, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
    setShowMobileQueue(false);
    if (!audioRef.current) return;

    const attempt = ++playbackAttemptRef.current;
    cancelPendingLastTrackCache();
    fallbackAttemptedForRef.current = null;
    fallbackPromiseRef.current = null;
    lastPlaybackFailureRef.current = null;
    if (!options?.forceFresh) {
      localReloadAttemptedForRef.current = null;
    }
    const startTime =
      typeof options?.startTime === "number" &&
      Number.isFinite(options.startTime) &&
      options.startTime > 0
        ? options.startTime
        : null;
    pendingRestoreRef.current = null;
    pendingSeekRef.current = startTime;
    pausedPositionRef.current = startTime ?? 0;
    currentTimeRef.current = startTime ?? 0;
    persistPlaybackState({
      track,
      position: startTime ?? 0,
      duration: startTime ? durationRef.current : 0,
    });
    const trackLocal = getTrackLocalSession(track);
    const remoteFileId = getTrackRemoteFileId(track);

    if (track.remoteUnifiedTrackId) {
      try {
        remoteClientRef.current?.close();
        remoteClientRef.current = null;
        const resolved = await ownifyApi.resolvePlayback(
          track.remoteUnifiedTrackId,
          track.remoteSourceRefId,
        );
        if (attempt !== playbackAttemptRef.current) return;
        const audio = audioRef.current;
        if (activeAudioUrlRef.current) {
          URL.revokeObjectURL(activeAudioUrlRef.current);
          activeAudioUrlRef.current = null;
        }

        const rawFallback = resolved.relayUrl || resolved.streamUrl;
        const apiOrigin = /^https?:\/\//i.test(API_BASE)
          ? API_BASE.replace(/\/api\/?$/, "")
          : "";
        const fallbackUrl =
          rawFallback && rawFallback.startsWith("/")
            ? `${apiOrigin}${rawFallback}`
            : rawFallback;
        const startHttpPlayback = async (url: string) => {
          audio.src = url;
          audio.playbackRate = playbackRate;
          audio.volume = isMuted ? 0 : volume;
          audio.load();
          await audio.play();
          if (attempt === playbackAttemptRef.current) setIsPlaying(true);
        };

        // Prefer real WebRTC P2P when TURN/STUN signaling is configured;
        // automatically fall back to ephemeral HTTP pass-through relay if
        // peer negotiation isn't answered within 4s.
        if (
          resolved.transport === "webrtc" &&
          resolved.signalingUrl &&
          Array.isArray(resolved.iceServers) &&
          resolved.iceServers.length > 0 &&
          typeof RTCPeerConnection !== "undefined"
        ) {
          let settled = false;
          const chunks: ArrayBuffer[] = [];
          const client = new RemoteStreamClient({
            onState: (state) => {
              if (attempt !== playbackAttemptRef.current || settled) return;
              if (state === "error" || state === "closed") {
                settled = true;
                client.close();
                if (fallbackUrl) void startHttpPlayback(fallbackUrl);
              }
            },
            onChunk: (chunk) => {
              if (attempt !== playbackAttemptRef.current) return;
              chunks.push(chunk);
              if (!settled && chunks.length >= 2) {
                settled = true;
                const blob = new Blob(chunks, {
                  type: track.mimeType || "audio/mpeg",
                });
                const blobUrl = URL.createObjectURL(blob);
                activeAudioUrlRef.current = blobUrl;
                void startHttpPlayback(blobUrl);
              }
            },
          });
          remoteClientRef.current = client;
          client.connect({
            sessionId: resolved.sessionId,
            playbackToken: resolved.playbackToken,
            signalingUrl: resolved.signalingUrl,
            iceServers: resolved.iceServers,
            expiresAt: resolved.expiresAt,
          });
          setTimeout(() => {
            if (attempt !== playbackAttemptRef.current || settled) return;
            settled = true;
            client.close();
            if (fallbackUrl) void startHttpPlayback(fallbackUrl);
          }, 4000);
          return;
        }

        if (!fallbackUrl) {
          throw new Error("Remote stream URL unavailable for this track.");
        }
        await startHttpPlayback(fallbackUrl);
      } catch (err) {
        if (attempt !== playbackAttemptRef.current) return;
        setError(
          `Could not stream from ${track.remoteDeviceName || "remote PC"}: ${(err as Error).message}`,
        );
        setIsPlaying(false);
      }
      return;
    }

    if (trackLocal) {
      try {
        let file = await trackLocal.getFile(remoteFileId, {
          fresh: Boolean(options?.forceFresh),
        });
        if (attempt !== playbackAttemptRef.current) return;
        if (file && !(await isLocalFileReadable(file)) && !options?.forceFresh) {
          file = await trackLocal.getFile(remoteFileId, { fresh: true });
          if (attempt !== playbackAttemptRef.current) return;
        }
        if (!file || !(await isLocalFileReadable(file))) {
          pendingSeekRef.current = null;
          setError(
            `Lost access to local file "${track.name}". Please re-select your local files or folder.`,
          );
          setIsPlaying(false);
          return;
        }
        const mime = resolveAudioMimeType(
          file.name,
          file.type || track.mimeType,
        );
        const canPlay = audioRef.current.canPlayType(mime);
        if (!canPlay) {
          const ok = await tryAudioFallback(track);
          if (ok) return;
        }
        const playableBlob =
          file.type === mime ? file : file.slice(0, file.size, mime);
        const prevUrl = activeAudioUrlRef.current;
        const nextUrl = URL.createObjectURL(playableBlob);
        activeAudioUrlRef.current = nextUrl;
        audioRef.current.src = nextUrl;
        audioRef.current.load();
        revokeObjectUrlSoon(prevUrl);
        ensureIosAudioGraph();
        audioRef.current.play().catch((err: unknown) => {
          if ((err as { name?: string })?.name === "AbortError") return;
          if (
            !options?.forceFresh &&
            localReloadAttemptedForRef.current !== track.providerFileId &&
            attempt === playbackAttemptRef.current
          ) {
            localReloadAttemptedForRef.current = track.providerFileId;
            const resumeAt =
              audioRef.current?.currentTime || startTime || 0;
            void playTrack(track, { startTime: resumeAt, forceFresh: true });
            return;
          }
          void tryAudioFallback(track).then((ok) => {
            if (!ok && attempt === playbackAttemptRef.current) {
              setIsPlaying(false);
              setError(
                lastPlaybackFailureRef.current ||
                  `Your browser could not decode "${track.name}".`,
              );
            }
          });
        });
        setIsPlaying(true);
      } catch (err: unknown) {
        if (attempt !== playbackAttemptRef.current) return;
        pendingSeekRef.current = null;
        const domName = (err as { name?: string })?.name;
        if (
          err instanceof LocalPermissionError ||
          domName === "NotAllowedError" ||
          domName === "SecurityError"
        ) {
          setLocalPermissionPrompt({
            id: trackLocal.id,
            label: trackLocal.label,
          });
          setError(
            `Permission needed to access "${trackLocal.label}". Re-open the folder to resume playback.`,
          );
        } else if (domName === "NotReadableError" || domName === "NotFoundError") {
          setError(
            `Lost access to local file "${track.name}". Please re-select your local files or folder.`,
          );
        } else {
          setError(`Failed to open local audio file "${track.name}".`);
        }
        setIsPlaying(false);
      }
      return;
    }

    const url = streamUrl(track);
    const cacheKey = `${sourceKey || "remote"}:${remoteFileId}`;

    if (lastCachedKeyRef.current === cacheKey) {
      try {
        const cachedBlob = await getCachedLastTrack(cacheKey);
        if (attempt !== playbackAttemptRef.current || !audioRef.current) return;
        if (cachedBlob) {
          const mime = resolveAudioMimeType(
            track.name,
            cachedBlob.type || track.mimeType,
          );
          const playableBlob =
            cachedBlob.type === mime
              ? cachedBlob
              : cachedBlob.slice(0, cachedBlob.size, mime);
          const prevUrl = activeAudioUrlRef.current;
          const nextUrl = URL.createObjectURL(playableBlob);
          activeAudioUrlRef.current = nextUrl;
          audioRef.current.src = nextUrl;
          audioRef.current.load();
          if (prevUrl) URL.revokeObjectURL(prevUrl);
          ensureIosAudioGraph();
          audioRef.current.play().catch((err: unknown) => {
            if ((err as { name?: string })?.name === "AbortError") return;
            setIsPlaying(false);
          });
          setIsPlaying(true);
          return;
        }
        // Key was stale (IndexedDB cleared externally); fall back to stream
        lastCachedKeyRef.current = null;
        localStorage.removeItem(LAST_CACHED_TRACK_KEY);
      } catch {
        lastCachedKeyRef.current = null;
      }
    }

    const prevUrl = activeAudioUrlRef.current;
    activeAudioUrlRef.current = null;
    audioRef.current.src = url;
    audioRef.current.load();
    if (prevUrl) URL.revokeObjectURL(prevUrl);
    ensureIosAudioGraph();
    audioRef.current.play().catch((err: unknown) => {
      if ((err as { name?: string })?.name === "AbortError") return;
      void tryAudioFallback(track).then((ok) => {
        if (!ok && attempt === playbackAttemptRef.current) {
          setIsPlaying(false);
        }
      });
    });
    setIsPlaying(true);
    scheduleLastTrackCache(track, cacheKey, url, attempt);
  }

  function streamUrl(track: Track): string {
    const trackSid = getTrackSourceId(track);
    const remoteFileId = getTrackRemoteFileId(track);
    return `${API_BASE}/sources/${trackSid}/stream/${encodeURIComponent(remoteFileId)}`;
  }

  function pausePlayback(): void {
    const audio = audioRef.current;
    if (!audio) return;
    pausedPositionRef.current = audio.currentTime || currentTime;
    persistPlaybackState({ position: pausedPositionRef.current });
    audio.pause();
    const isTrackLocal = Boolean(current && getTrackLocalSession(current));
    if (!isTrackLocal && !activeAudioUrlRef.current) {
      audio.removeAttribute("src");
      audio.load();
    }
    setIsPlaying(false);
  }

  const isLocalMode = Boolean(
    localSession || (sourceKey && !/^https?:\/\//i.test(sourceKey)),
  );

  const currentArtSrc = currentMetadata?.artUrl
    ? currentMetadata.artUrl
    : currentMetadata?.hasArt &&
        current &&
        !getTrackLocalSession(current) &&
        !current.remoteUnifiedTrackId &&
        getTrackSourceId(current)
      ? `${API_BASE}/sources/${getTrackSourceId(current)}/art/${encodeURIComponent(getTrackRemoteFileId(current))}`
      : null;

  // Lock screen / notification controls — this is what makes it feel like a
  // real music app instead of a webpage playing sound.
  useEffect(() => {
    if (!("mediaSession" in navigator) || !current) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: currentMetadata?.title || trackTitleWithoutExt(current.name),
      artist:
        currentMetadata?.artist ||
        (isLocalMode ? "Local library" : "From your library"),
      album: currentMetadata?.album || "",
      artwork: currentArtSrc ? [{ src: currentArtSrc }] : undefined,
    });
    navigator.mediaSession.setActionHandler("play", togglePlayback);
    navigator.mediaSession.setActionHandler("pause", pausePlayback);
    navigator.mediaSession.setActionHandler("nexttrack", () => playNext());
    navigator.mediaSession.setActionHandler("previoustrack", () => playPrev());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, currentMetadata, currentArtSrc, isLocalMode, tracks]);

  function playNext(): void {
    const queue = visibleTracks.length > 0 ? visibleTracks : tracks;
    if (!queue.length) return;
    if (repeatMode === "one" && current) {
      audioRef.current!.currentTime = 0;
      void audioRef.current!.play();
      return;
    }
    const idx = queue.findIndex(
      (t) => t.providerFileId === current?.providerFileId,
    );
    if (shuffle && queue.length > 1) {
      const choices = queue.filter(
        (track) => track.providerFileId !== current?.providerFileId,
      );
      void playTrack(choices[Math.floor(Math.random() * choices.length)]);
    } else if (idx >= 0 && idx < queue.length - 1) {
      void playTrack(queue[idx + 1]);
    } else if (repeatMode === "all") {
      void playTrack(queue[0]);
    } else {
      setIsPlaying(false);
    }
  }

  function playPrev(): void {
    const queue = visibleTracks.length > 0 ? visibleTracks : tracks;
    const idx = queue.findIndex(
      (t) => t.providerFileId === current?.providerFileId,
    );
    if (idx > 0) void playTrack(queue[idx - 1]);
  }

  function togglePlayback(): void {
    if (!audioRef.current) return;
    if (audioRef.current.paused) {
      if (!current) return;
      if (
        (current && getTrackLocalSession(current)) ||
        activeAudioUrlRef.current
      ) {
        if (
          audioRef.current.src &&
          activeAudioUrlRef.current &&
          !audioRef.current.error &&
          audioRef.current.readyState > 0
        ) {
          ensureIosAudioGraph();
          audioRef.current.play().catch((err: unknown) => {
            if ((err as { name?: string })?.name === "AbortError") return;
            const resumeAt =
              audioRef.current?.currentTime ||
              pausedPositionRef.current ||
              currentTime;
            void playTrack(current, {
              startTime: resumeAt,
              forceFresh: Boolean(getTrackLocalSession(current)),
            });
          });
        } else {
          const resumeAt =
            pausedPositionRef.current || audioRef.current.currentTime || currentTime;
          void playTrack(current, {
            startTime: resumeAt,
            forceFresh: Boolean(getTrackLocalSession(current)),
          });
        }
        return;
      }
      const resumeAt =
        pausedPositionRef.current || audioRef.current.currentTime || currentTime;
      void playTrack(current, { startTime: resumeAt });
    } else {
      pausePlayback();
    }
  }

  function cleanMetaText(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    if (!trimmed || /^nan$/i.test(trimmed)) return undefined;
    return trimmed;
  }

  function cleanMetaYear(value: unknown): number | undefined {
    if (typeof value === "number") {
      return Number.isFinite(value) && value > 0 && value <= 9999
        ? Math.trunc(value)
        : undefined;
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed || /^nan$/i.test(trimmed)) return undefined;
      const fourDigit = trimmed.match(/\b(1\d{3}|2\d{3})\b/);
      if (fourDigit) return Number(fourDigit[1]);
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed > 0 && parsed <= 9999) {
        return Math.trunc(parsed);
      }
    }
    return undefined;
  }

  function sanitizeMetadata(raw: Metadata | null | undefined): Metadata | null {
    if (!raw) return null;
    const genre = Array.isArray(raw.genre)
      ? Array.from(
          new Set(
            raw.genre
              .map((item) => cleanMetaText(item))
              .filter((item): item is string => Boolean(item)),
          ),
        )
      : undefined;
    return {
      title: cleanMetaText(raw.title),
      artist: cleanMetaText(raw.artist),
      album: cleanMetaText(raw.album),
      genre: genre && genre.length > 0 ? genre : undefined,
      year: cleanMetaYear(raw.year),
      codec: cleanMetaText(raw.codec),
      lossless: typeof raw.lossless === "boolean" ? raw.lossless : undefined,
      sampleRate:
        typeof raw.sampleRate === "number" && raw.sampleRate > 0
          ? raw.sampleRate
          : undefined,
      bitsPerSample:
        typeof raw.bitsPerSample === "number" && raw.bitsPerSample > 0
          ? raw.bitsPerSample
          : undefined,
      bitrate:
        typeof raw.bitrate === "number" && raw.bitrate > 0
          ? raw.bitrate
          : undefined,
      numberOfChannels:
        typeof raw.numberOfChannels === "number" && raw.numberOfChannels > 0
          ? raw.numberOfChannels
          : undefined,
      hasArt: Boolean(raw.hasArt),
      artUrl: raw.artUrl,
    };
  }

  function splitSongNameAndExt(filename: string | undefined): {
    title: string;
    ext: string;
  } {
    const raw = (filename ?? "").trim();
    if (!raw) return { title: "", ext: "" };
    const match = raw.match(/^(.+?)\.([a-zA-Z0-9]{1,8})$/);
    if (!match) return { title: raw, ext: "" };
    return {
      title: match[1].trim() || raw,
      ext: match[2].toUpperCase(),
    };
  }

  function trackTitleWithoutExt(filename: string | undefined): string {
    return splitSongNameAndExt(filename).title;
  }

  function getAudioQualityBadge(
    meta: Metadata | null,
    track: Track | null,
  ): {
    tier: "hires" | "lossless" | "standard";
    label: string;
    detail: string;
  } | null {
    if (!track) return null;
    const { ext } = splitSongNameAndExt(track.name);
    const losslessExts = new Set([
      "FLAC",
      "ALAC",
      "WAV",
      "WAVE",
      "AIFF",
      "AIF",
      "AIFC",
      "APE",
      "WV",
      "DSF",
      "DFF",
      "TTA",
      "TAK",
      "SHN",
      "OFR",
      "OFS",
      "MLP",
      "THD",
    ]);
    const isLossless =
      meta?.lossless === true ||
      (meta?.lossless === undefined && losslessExts.has(ext));
    const bits = meta?.bitsPerSample;
    const sr = meta?.sampleRate;
    const isHiRes =
      isLossless &&
      ((bits !== undefined && bits >= 24) || (sr !== undefined && sr > 48000));

    const srText = sr ? `${Number((sr / 1000).toFixed(1))} kHz` : "";
    const bitText = bits ? `${bits}-bit` : "";
    const kbpsText =
      !isLossless && meta?.bitrate
        ? `${Math.round(meta.bitrate / 1000)} kbps`
        : "";

    const detailParts = [bitText, srText, kbpsText].filter(Boolean);
    const codecLabel = meta?.codec
      ? meta.codec.replace(/^MPEG \d Layer 3$/i, "MP3").toUpperCase()
      : ext || "AUDIO";

    if (isHiRes) {
      return {
        tier: "hires",
        label: "HI-RES LOSSLESS",
        detail: detailParts.join(" / ") || codecLabel,
      };
    }
    if (isLossless) {
      return {
        tier: "lossless",
        label: "LOSSLESS",
        detail: detailParts.join(" / ") || codecLabel,
      };
    }
    return {
      tier: "standard",
      label: codecLabel,
      detail: detailParts.join(" / "),
    };
  }

  function formatTime(value: number): string {
    if (!Number.isFinite(value) || value < 0) return "0:00";
    return `${Math.floor(value / 60)}:${String(Math.floor(value % 60)).padStart(2, "0")}`;
  }

  function formatFileSize(bytes?: number): string {
    const size = typeof bytes === "number" ? bytes : Number(bytes);
    if (!Number.isFinite(size) || size <= 0) return "";
    if (size < 1024) return `${Math.round(size)} B`;
    if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
    if (size < 1024 * 1024 * 1024)
      return `${(size / (1024 * 1024)).toFixed(1)} MB`;
    return `${(size / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  /**
   * Derive auto-libraries from track folderPaths.
   * Every unique folder that directly contains at least one song becomes a
   * library entry (not just top-level/grandparent folders). Root-level tracks
   * with an empty folderPath are grouped into "Misc" ("__misc__").
   */
  const autoLibraries = useMemo<string[]>(() => {
    if (!tracks.length) return [];
    const seen = new Set<string>();
    for (const track of tracks) {
      const key = track.folderPath ? track.folderPath : "__misc__";
      seen.add(key);
    }
    // Sort by leaf folder display name (numeric, case-insensitive), Misc last
    return Array.from(seen).sort((a, b) => {
      if (a === "__misc__") return 1;
      if (b === "__misc__") return -1;
      const nameA = a.split("/").filter(Boolean).pop() ?? a;
      const nameB = b.split("/").filter(Boolean).pop() ?? b;
      const cmp = nameA.localeCompare(nameB, undefined, {
        numeric: true,
        sensitivity: "base",
      });
      return cmp !== 0
        ? cmp
        : a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
    });
  }, [tracks]);

  /** Auto-libraries visible in sidebar, respecting custom order and reorder mode. */
  const visibleAutoLibs = useMemo(() => {
    const available = autoLibraries.filter((k) => !removedAutoLibs.includes(k));
    if (reorderMode) {
      return pendingAutoOrder.filter((k) => available.includes(k));
    }
    const ordered = autoLibsOrder.filter((k) => available.includes(k));
    const unordered = available.filter((k) => !autoLibsOrder.includes(k));
    return [...ordered, ...unordered];
  }, [
    autoLibraries,
    removedAutoLibs,
    autoLibsOrder,
    reorderMode,
    pendingAutoOrder,
  ]);

  const folderBasePrefix = useMemo<string | null>(() => {
    if (selectedView === "all") return "";
    return null;
  }, [selectedView]);

  const activeFolderPrefix =
    folderBasePrefix === null ? null : selectedSubfolder || folderBasePrefix;

  const childFolders = useMemo<
    Array<{ name: string; fullPath: string; count: number }>
  >(() => {
    if (activeFolderPrefix === null) return [];
    const counts = new Map<string, number>();
    for (const track of tracks) {
      if (!track.folderPath) continue;
      let remainder = "";
      if (activeFolderPrefix === "") {
        remainder = track.folderPath;
      } else if (track.folderPath.startsWith(`${activeFolderPrefix}/`)) {
        remainder = track.folderPath.slice(activeFolderPrefix.length + 1);
      } else {
        continue;
      }
      if (!remainder) continue;
      const childName = remainder.split("/")[0];
      counts.set(childName, (counts.get(childName) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .sort(([a], [b]) =>
        a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }),
      )
      .map(([name, count]) => ({
        name,
        fullPath: activeFolderPrefix ? `${activeFolderPrefix}/${name}` : name,
        count,
      }));
  }, [tracks, activeFolderPrefix]);

  useEffect(() => {
    if (!query.trim()) {
      setDebouncedQuery("");
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedQuery(query);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  const trackIdSet = useMemo(
    () => new Set(tracks.map((t) => t.providerFileId)),
    [tracks],
  );

  const likedInLibraryCount = useMemo(
    () => likedTrackIds.filter((id) => trackIdSet.has(id)).length,
    [likedTrackIds, trackIdSet],
  );

  const visibleTracks = useMemo<Track[]>(() => {
    const normalizedQuery = debouncedQuery.trim().toLowerCase();
    let sourceTracks = tracks;
    if (selectedView === "liked")
      sourceTracks = tracks.filter((track) =>
        likedTrackIds.includes(track.providerFileId),
      );
    else if (selectedView === "recent") {
      const rank = new Map(recentTrackIds.map((id, i) => [id, i]));
      sourceTracks = tracks
        .filter((track) => rank.has(track.providerFileId))
        .sort(
          (a, b) =>
            (rank.get(a.providerFileId) ?? 999) -
            (rank.get(b.providerFileId) ?? 999),
        );
    } else if (selectedView === "local")
      sourceTracks = tracks.filter((track) => Boolean(track.localSessionId));
    else if (selectedView === "remote")
      sourceTracks = tracks.filter((track) => Boolean(track.remoteUnifiedTrackId));
    else if (selectedView === "drive")
      sourceTracks = tracks.filter(
        (track) => !track.localSessionId && !track.remoteUnifiedTrackId,
      );
    else if (selectedView.startsWith("auto:")) {
      const libKey = selectedView.slice(5);
      if (libKey === "__misc__") {
        sourceTracks = tracks.filter((track) => !track.folderPath);
      } else {
        sourceTracks = tracks.filter((track) => track.folderPath === libKey);
      }
    } else if (selectedView === "all" && selectedSubfolder) {
      sourceTracks = tracks.filter(
        (track) =>
          track.folderPath === selectedSubfolder ||
          track.folderPath?.startsWith(`${selectedSubfolder}/`),
      );
    } else if (selectedView !== "all") {
      const playlist = playlists.find((item) => item.id === selectedView);
      if (playlist)
        sourceTracks = playlist.trackIds
          .map((id) => tracks.find((t) => t.providerFileId === id)!)
          .filter(Boolean);
    }

    let savedOrder: string[];
    if (
      selectedView !== "all" &&
      selectedView !== "liked" &&
      !selectedView.startsWith("auto:")
    ) {
      const pl = playlists.find((p) => p.id === selectedView);
      savedOrder = pl?.trackIds ?? [];
    } else {
      savedOrder = trackOrders[sourceKey] ?? [];
    }
    const orderIndex = new Map(savedOrder.map((id, index) => [id, index]));
    const orderedTracks = [...sourceTracks].sort((a, b) => {
      if (sortMode === "name-asc") return a.name.localeCompare(b.name);
      if (sortMode === "name-desc") return b.name.localeCompare(a.name);
      return (
        (orderIndex.get(a.providerFileId) ?? Number.MAX_SAFE_INTEGER) -
        (orderIndex.get(b.providerFileId) ?? Number.MAX_SAFE_INTEGER)
      );
    });
    if (!normalizedQuery) return orderedTracks;
    return orderedTracks.filter((track) =>
      track.name.toLowerCase().includes(normalizedQuery),
    );
  }, [
    debouncedQuery,
    tracks,
    selectedView,
    selectedSubfolder,
    likedTrackIds,
    playlists,
    trackOrders,
    sourceKey,
    sortMode,
  ]);

  useEffect(() => {
    if (trackListContainer) {
      trackListContainer.scrollTop = 0;
    }
    setListScrollTop(0);
  }, [
    trackListContainer,
    selectedView,
    selectedSubfolder,
    debouncedQuery,
    sortMode,
    sourceId,
  ]);

  const isCompactLandscape = windowHeight <= 520;
  const baseRowHeight = isCompactLandscape
    ? 48
    : listViewportWidth <= 760
      ? 64
      : 74;
  const songsPerScreen = Math.max(
    1,
    Math.floor(listViewportHeight / baseRowHeight),
  );
  const fittedRowHeight =
    listViewportHeight >= baseRowHeight
      ? Math.floor(listViewportHeight / songsPerScreen)
      : baseRowHeight;
  const rowHeight =
    visibleTracks.length >= songsPerScreen ? fittedRowHeight : baseRowHeight;

  const virtualOverscan = 3;
  const virtualStartIndex = Math.max(
    0,
    Math.floor(listScrollTop / rowHeight) - virtualOverscan,
  );
  const virtualEndIndex = Math.min(
    visibleTracks.length,
    Math.ceil((listScrollTop + listViewportHeight) / rowHeight) +
      virtualOverscan,
  );
  const virtualTracks = visibleTracks.slice(virtualStartIndex, virtualEndIndex);
  const totalVirtualHeight = visibleTracks.length * rowHeight;

  useEffect(() => {
    if (!trackListContainer || !current) return;
    const idx = visibleTracks.findIndex(
      (t) => t.providerFileId === current.providerFileId,
    );
    if (idx < 0) return;
    const itemTop = idx * rowHeight;
    const itemBottom = itemTop + rowHeight;
    const viewTop = trackListContainer.scrollTop;
    const viewBottom = viewTop + listViewportHeight;
    if (itemTop < viewTop) {
      trackListContainer.scrollTop = itemTop;
    } else if (itemBottom > viewBottom) {
      trackListContainer.scrollTop = itemBottom - listViewportHeight;
    }
  }, [
    current?.providerFileId,
    trackListContainer,
    visibleTracks,
    rowHeight,
    listViewportHeight,
  ]);

  const currentIsLiked = current
    ? likedTrackIds.includes(current.providerFileId)
    : false;
  const selectedPlaylist = playlists.find(
    (playlist) => playlist.id === selectedView,
  );

  /** Human-readable title for the current view. */
  const viewTitle = useMemo(() => {
    if (selectedView === "liked") return "Liked songs";
    if (selectedView === "recent") return "Recently played";
    if (selectedView === "local") return "Local music";
    if (selectedView === "remote") return "Remote PCs";
    if (selectedView === "drive") return "Google Drive";
    if (selectedView === "all") return "All songs";
    if (selectedView === "auto:__misc__") return "Misc";
    if (selectedView.startsWith("auto:"))
      return libDisplayName(selectedView.slice(5));
    return selectedPlaylist?.name ?? "All songs";
  }, [selectedView, selectedPlaylist, customLibNames]);

  function cycleRepeat(): void {
    setRepeatMode((mode) =>
      mode === "none" ? "all" : mode === "all" ? "one" : "none",
    );
  }

  function reorderTrack(draggedId: string, targetTrackId: string): void {
    if (!draggedId || draggedId === targetTrackId) return;

    const isPlaylist =
      selectedView !== "all" &&
      selectedView !== "liked" &&
      !selectedView.startsWith("auto:");
    const activeKey =
      sourceKey || localStorage.getItem(ACTIVE_SOURCE_KEY) || "default";

    if (isPlaylist) {
      const pl = playlists.find((p) => p.id === selectedView);
      if (!pl) return;
      const order = [...pl.trackIds];
      const fromIdx = order.indexOf(draggedId);
      const toIdx = order.indexOf(targetTrackId);
      if (fromIdx < 0 || toIdx < 0) return;
      order.splice(fromIdx, 1);
      order.splice(toIdx, 0, draggedId);
      persistPlaylists(
        playlists.map((p) =>
          p.id === selectedView ? { ...p, trackIds: order } : p,
        ),
      );
    } else {
      const currentOrder =
        trackOrders[activeKey] ?? tracks.map((t) => t.providerFileId);
      const globalOrder = [...currentOrder];
      for (const t of tracks) {
        if (!globalOrder.includes(t.providerFileId)) {
          globalOrder.push(t.providerFileId);
        }
      }
      const fromIndex = globalOrder.indexOf(draggedId);
      const toIndex = globalOrder.indexOf(targetTrackId);
      if (fromIndex < 0 || toIndex < 0) return;

      globalOrder.splice(fromIndex, 1);
      globalOrder.splice(toIndex, 0, draggedId);
      saveTrackOrder(globalOrder, activeKey);
    }
    setDraggedTrackId(null);
    setDropTargetTrackId(null);
  }

  function moveTrackInList(trackId: string, direction: "up" | "down"): void {
    const currentList = visibleTracks;
    const idx = currentList.findIndex((t) => t.providerFileId === trackId);
    if (idx < 0) return;
    const targetIdx = direction === "up" ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= currentList.length) return;
    const targetTrackId = currentList[targetIdx].providerFileId;
    reorderTrack(trackId, targetTrackId);
  }

  /** Enter song-list reorder mode - snapshot the current order so Cancel can revert. */
  function enterTrackReorderMode(): void {
    setSortMode("custom");
    const isPlaylist =
      selectedView !== "all" &&
      selectedView !== "liked" &&
      !selectedView.startsWith("auto:");
    const activeKey =
      sourceKey || localStorage.getItem(ACTIVE_SOURCE_KEY) || "default";
    if (isPlaylist) {
      const pl = playlists.find((p) => p.id === selectedView);
      setTrackOrderSnapshot(pl?.trackIds ?? []);
    } else {
      setTrackOrderSnapshot(
        trackOrders[activeKey] ?? tracks.map((t) => t.providerFileId),
      );
    }
    setTrackReorderMode(true);
  }

  function saveTrackReorder(): void {
    setTrackReorderMode(false);
    setDraggedTrackId(null);
    setDropTargetTrackId(null);
  }

  function cancelTrackReorder(): void {
    if (trackOrderSnapshot.length > 0) {
      const isPlaylist =
        selectedView !== "all" &&
        selectedView !== "liked" &&
        !selectedView.startsWith("auto:");
      const activeKey =
        sourceKey || localStorage.getItem(ACTIVE_SOURCE_KEY) || "default";
      if (isPlaylist) {
        persistPlaylists(
          playlists.map((p) =>
            p.id === selectedView ? { ...p, trackIds: trackOrderSnapshot } : p,
          ),
        );
      } else {
        saveTrackOrder(trackOrderSnapshot, activeKey);
      }
    }
    setTrackReorderMode(false);
    setDraggedTrackId(null);
    setDropTargetTrackId(null);
  }

  function handleSeek(event: React.ChangeEvent<HTMLInputElement>): void {
    const nextTime = Number(event.target.value);
    if (!Number.isFinite(nextTime) || nextTime < 0) return;
    if (audioRef.current && audioRef.current.readyState > 0) {
      try {
        audioRef.current.currentTime = nextTime;
      } catch {
        // will apply when playback loads
      }
    } else {
      pendingSeekRef.current = nextTime;
    }
    pausedPositionRef.current = nextTime;
    currentTimeRef.current = nextTime;
    setCurrentTime(nextTime);
    persistPlaybackState({ position: nextTime });
  }

  function handleVolume(event: React.ChangeEvent<HTMLInputElement>): void {
    const rawVolume = Number(event.target.value);
    if (!Number.isFinite(rawVolume)) return;
    const nextVolume = Math.max(0, Math.min(1, rawVolume));
    const nextMuted = nextVolume === 0;
    ensureIosAudioGraph(nextVolume, nextMuted);
    setVolume(nextVolume);
    setIsMuted(nextMuted);
    applyOutputVolume(nextVolume, nextMuted);
  }

  function reconnect(link: string): void {
    if (link === ALL_DRIVE_SENTINEL) {
      const savedRefreshToken =
        localStorage.getItem(REFRESH_TOKEN_KEY) ?? undefined;
      if (!savedRefreshToken) {
        void signInWithGoogle(ALL_DRIVE_SENTINEL, false);
        return;
      }
      setIsScanningDrive(true);
      void addSource({
        folderId: ALL_DRIVE_SENTINEL,
        refreshToken: savedRefreshToken,
      }).finally(() => setIsScanningDrive(false));
      return;
    }
    setLinkInput(link);
    void addSource({ url: link, shareUrl: link });
  }

  function handleAudioError(): void {
    if (!audioRef.current?.getAttribute("src")) return;
    if (current) {
      const trackLocal = getTrackLocalSession(current);
      if (
        trackLocal &&
        localReloadAttemptedForRef.current !== current.providerFileId
      ) {
        localReloadAttemptedForRef.current = current.providerFileId;
        const resumeAt =
          audioRef.current.currentTime ||
          pausedPositionRef.current ||
          currentTime;
        void playTrack(current, { startTime: resumeAt, forceFresh: true });
        return;
      }
      void tryAudioFallback(current).then((ok) => {
        if (ok) return;
        setIsPlaying(false);
        if (!sourceAuthenticated && /drive\.google\.com/.test(sourceKey)) {
          setLinkInput(sourceKey);
          setPendingAuthLink(sourceKey);
          setAuthFolderId(sourceKey);
          setAuthRequired(true);
          setSourceId(null);
          setTracks([]);
          setError("Google requires sign-in before this file can be streamed.");
        } else {
          setError(
            lastPlaybackFailureRef.current ||
              `Could not play "${current.name}". The file codec may not be supported by this browser.`,
          );
        }
      });
      return;
    }
    setIsPlaying(false);
    if (!sourceAuthenticated && /drive\.google\.com/.test(sourceKey)) {
      setLinkInput(sourceKey);
      setPendingAuthLink(sourceKey);
      setAuthFolderId(sourceKey);
      setAuthRequired(true);
      setSourceId(null);
      setTracks([]);
      setError("Google requires sign-in before this file can be streamed.");
    } else {
      setError("The audio provider could not open this track.");
    }
  }

  function openGoogleDriveSheet(append = false): void {
    setDriveSheetAppend(append);
    setDriveSheetError(null);
    setDriveSheetLink("");
    setAuthRequired(false);
    setDriveSheetMode("choose");
  }

  async function handleResyncDrive(): Promise<void> {
    if (!sourceId || isResyncing) return;
    setIsResyncing(true);
    setLocalNotice("Syncing Google Drive…");
    try {
      const res = await fetch(`${API_BASE}/sources/${sourceId}/resync`, {
        method: "POST",
      });
      const data = (await res.json()) as { trackCount?: number; error?: string };
      if (!res.ok) throw new Error(data.error ?? "Sync failed");
      const tracksRes = await fetch(`${API_BASE}/sources/${sourceId}/tracks`);
      const tracksData = (await tracksRes.json()) as { tracks?: Track[] };
      if (tracksRes.ok && tracksData.tracks) {
        const label = deriveSourceLabel(sourceKey || ALL_DRIVE_SENTINEL);
        const taggedTracks: Track[] = tracksData.tracks.map((t) => ({
          ...t,
          remoteFileId: t.providerFileId,
          trackSourceId: sourceId,
        }));
        const entry: LoadedSourceEntry = {
          id: sourceId,
          kind: "remote",
          label,
          key: sourceKey || sourceId,
          trackCount: taggedTracks.length,
        };
        const shouldAppend = loadedSourcesRef.current.length > 1;
        const nextTracks = mergeSourceIntoLibrary(
          taggedTracks,
          entry,
          shouldAppend,
        );
        writePersistedSources(loadedSourcesRef.current);
        syncSavedTrackOrder(nextTracks, sourceKey || ALL_DRIVE_SENTINEL);
        setLocalNotice(`Synced ${taggedTracks.length} songs from Google Drive.`);
      }
    } catch (err) {
      setLocalNotice((err as Error).message || "Could not sync Google Drive.");
    } finally {
      setIsResyncing(false);
    }
  }

  async function signInWithGoogle(
    explicitTarget?: string,
    append = false,
  ): Promise<void> {
    setError(null);
    setDriveSheetError(null);
    const target =
      explicitTarget || authFolderId || pendingAuthLink || linkInput;
    sessionStorage.setItem(PENDING_AUTH_LINK_KEY, target);
    sessionStorage.setItem(PENDING_AUTH_APPEND_KEY, append ? "1" : "0");
    try {
      const ownifyToken = getStoredOwnifyToken();
      const res = await fetch(
        `${API_BASE}/auth/google/start?folderId=${encodeURIComponent(target)}`,
        ownifyToken
          ? { headers: { Authorization: `Bearer ${ownifyToken}` } }
          : undefined,
      );
      const data = (await res.json()) as {
        authorizationUrl?: string;
        error?: string;
      };
      if (!res.ok) {
        const msg = data.error ?? "Failed to start sign-in";
        setError(msg);
        setDriveSheetError(msg);
        return;
      }
      window.location.assign(data.authorizationUrl ?? "");
    } catch (err) {
      const msg = (err as Error).message || "Failed to start sign-in";
      setError(msg);
      setDriveSheetError(msg);
    }
  }

  async function syncRemotePcLibraryIntoPlayer(options?: {
    openPlayer?: boolean;
  }): Promise<number> {
    if (!getStoredOwnifyToken()) {
      setRemotePcTrackCount(0);
      return 0;
    }
    try {
      const [devRes, trkRes] = await Promise.all([
        ownifyApi.listDevices(),
        ownifyApi.listUnifiedTracks({ provider: "remote-desktop", limit: 200 }),
      ]);
      const devMap = new Map(devRes.devices.map((d) => [d.id, d]));
      const remoteTracks: Track[] = [];
      const sourceCounts = new Map<string, { id: string; label: string; count: number }>();

      for (const trk of trkRes.items) {
        const ref = trk.sources.find((s) => s.provider === "remote-desktop");
        if (!ref) continue;
        const dev = ref.sourceDeviceId ? devMap.get(ref.sourceDeviceId) : undefined;
        if (dev?.revokedAt) continue;
        const devName = dev?.name || "Remote PC";
        const folderPath = ref.folderPath ? `${devName}/${ref.folderPath}` : devName;
        const trackId = `remote:${trk.id}`;
        remoteTracks.push({
          providerFileId: trackId,
          remoteFileId: ref.externalFileId,
          remoteUnifiedTrackId: trk.id,
          remoteSourceRefId: ref.id,
          remoteDeviceName: devName,
          name: ref.fileName || trk.title,
          size: ref.size || 0,
          mimeType: ref.mimeType || "audio/mpeg",
          folderPath,
        });
        const existing = sourceCounts.get(ref.sourceId);
        if (existing) existing.count += 1;
        else sourceCounts.set(ref.sourceId, { id: `remote-src:${ref.sourceId}`, label: devName, count: 1 });
      }

      setRemotePcTrackCount(remoteTracks.length);

      setTracks((prev) => {
        const nonRemote = prev.filter((t) => !t.remoteUnifiedTrackId);
        const merged = [...nonRemote, ...remoteTracks];
        tracksRef.current = merged;
        return merged;
      });

      if (remoteTracks.length > 0) {
        setLoadedSources((prev) => {
          const nonRemote = prev.filter((s) => !s.id.startsWith("remote-src:"));
          const remoteEntries: LoadedSourceEntry[] = Array.from(sourceCounts.values()).map((sc) => ({
            id: sc.id,
            kind: "remote",
            label: sc.label,
            key: sc.id,
            trackCount: sc.count,
          }));
          const merged = [...nonRemote, ...remoteEntries];
          loadedSourcesRef.current = merged;
          return merged;
        });

        if (options?.openPlayer) {
          setSourceId((prev) => prev || "ownify-remote");
          setSourceKey((prev) => prev || "ownify-remote");
          setSelectedView("all");
          navigate("/player");
        }
      }

      return remoteTracks.length;
    } catch {
      return 0;
    }
  }

  useEffect(() => {
    void syncRemotePcLibraryIntoPlayer();
    const onFocus = () => {
      if (getStoredOwnifyToken()) void syncRemotePcLibraryIntoPlayer();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Automatically push local/Drive track metadata when signed into Ownify
  // so every device on the same account stays in sync with zero manual steps.
  useEffect(() => {
    if (!getStoredOwnifyToken()) return;
    const ownCount = tracks.filter((t) => !t.remoteUnifiedTrackId).length;
    if (ownCount === 0) return;
    const timer = window.setTimeout(() => {
      void autoSyncDeviceTracks({
        apiBase: API_BASE,
        isAppInstalled,
        loadedSources,
        tracks,
      }).catch(() => {
        // non-fatal background sync
      });
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [tracks, loadedSources, isAppInstalled]);

  // Automatically sync playlists, favourites & recently played across devices.
  useEffect(() => {
    if (!getStoredOwnifyToken()) return;
    const timer = window.setTimeout(() => {
      void autoSyncCollections({
        apiBase: API_BASE,
        isAppInstalled,
        playlists,
        likedTrackIds,
        recentTrackIds,
      }).catch(() => {
        // non-fatal background sync
      });
    }, 2000);
    return () => window.clearTimeout(timer);
  }, [playlists, likedTrackIds, recentTrackIds, isAppInstalled]);

  useEffect(() => {
    if (!sourceId || !pendingRemoteStreamRef.current || !audioRef.current) return;
    const url = pendingRemoteStreamRef.current;
    pendingRemoteStreamRef.current = null;
    audioRef.current.src = url;
    audioRef.current.load();
    void audioRef.current.play().catch((err) => {
      setError(`Remote playback failed: ${(err as Error).message}`);
    });
  }, [sourceId]);

  function getGreeting() {
    const hour = new Date().getHours();
    if (hour < 12) return " morning";
    if (hour < 18) return " afternoon";
    return " evening";
  }

  if (isInitializing) {
    const activeSource =
      typeof window !== "undefined"
        ? localStorage.getItem(ACTIVE_SOURCE_KEY)
        : null;
    const isDriveInit =
      activeSource === ALL_DRIVE_SENTINEL ||
      /drive\.google\.com/i.test(activeSource ?? "");
    return (
      <div className="init-screen" role="status" aria-live="polite">
        <div className="init-card">
          <img
            src="/ownify-favicon.svg"
            alt="Ownify"
            className="brand-mark"
          />
          <div className="init-spinner-row">
            <i className="fa-solid fa-spinner fa-spin" aria-hidden="true" />
            <strong>
              {isDriveInit
                ? "Reconnecting your Google Drive…"
                : "Loading your library…"}
            </strong>
          </div>
          <p>
            {isDriveInit
              ? "This can take a few seconds after a server restart."
              : "Restoring your music library."}
          </p>
          <button
            type="button"
            className="init-cancel-btn"
            onClick={() => {
              clearPersistedSources();
              clearPersistedPlaybackState();
              setIsInitializing(false);
              navigate("/login");
            }}
          >
            Cancel &amp; choose another library
          </button>
        </div>
      </div>
    );
  }

  return (
    <>
      {/* Shared hidden inputs for offline folder/file picking across /login and /player */}
      <input
        ref={(el) => {
          folderInputRef.current = el;
          if (el) {
            el.setAttribute("webkitdirectory", "");
            el.setAttribute("directory", "");
          }
        }}
        type="file"
        multiple
        tabIndex={-1}
        aria-hidden="true"
        style={{ display: "none" }}
        onChange={(e) => void handleLocalFilesSelected(e)}
      />
      <input
        ref={filesInputRef}
        type="file"
        multiple
        tabIndex={-1}
        aria-hidden="true"
        style={{ display: "none" }}
        onChange={(e) => void handleLocalFilesSelected(e)}
      />
      <Routes>
        <Route
          path="/login"
          element={
            sourceId ? (
              <Navigate to="/player" replace />
            ) : (
              <main className="connect-page">
                <div className="connect-orb orb-one" aria-hidden="true" />
                <div className="connect-orb orb-two" aria-hidden="true" />
                <section
                  className="connect-card"
                  aria-labelledby="connect-heading"
                >
                  <div className="connect-hero">
                    <div className="connect-brand-row" style={{ justifyContent: "space-between", width: "100%" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                        <img
                          src="/ownify-favicon.svg"
                          alt=""
                          aria-hidden="true"
                          className="brand-mark"
                        />
                        <div className="connect-brand-copy">
                          <span className="connect-brand-name">Ownify</span>
                          <span className="connect-brand-tagline">
                            One Account. Every Sound.
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setEcosystemTab("account");
                          setShowEcosystemDrawer(true);
                        }}
                        style={{
                          padding: "7px 12px",
                          borderRadius: 999,
                          fontSize: 12,
                          fontWeight: 600,
                          background: "rgba(216,243,106,0.14)",
                          color: "#d8f36a",
                          border: "1px solid rgba(216,243,106,0.3)",
                          whiteSpace: "nowrap",
                        }}
                      >
                        <i className="fa-solid fa-user" style={{ marginRight: 6 }} aria-hidden="true" />
                        Account
                      </button>
                    </div>

                    {remotePcTrackCount > 0 && (
                      <button
                        type="button"
                        className="primary-button"
                        style={{ width: "100%", justifyContent: "center", marginBottom: 10 }}
                        onClick={() => {
                          setSourceId((prev) => prev || "ownify-remote");
                          setSourceKey((prev) => prev || "ownify-remote");
                          setSelectedView("all");
                          navigate("/player");
                        }}
                      >
                        <i className="fa-solid fa-desktop" aria-hidden="true" />
                        <span>Open Remote PC Library ({remotePcTrackCount} songs)</span>
                        <i className="fa-solid fa-arrow-right" aria-hidden="true" />
                      </button>
                    )}

                    {!isOnline && (
                      <div
                        className="offline-badge"
                        role="status"
                        aria-live="polite"
                      >
                        <i className="fa-solid fa-wifi" aria-hidden="true" />{" "}
                        Offline mode · Local folders ready
                      </div>
                    )}

                    {!isAppInstalled &&
                      (deferredInstallPrompt || isIosBrowser) && (
                        <section
                          className="pwa-install-banner"
                          aria-label="Install Ownify app"
                        >
                          <div className="pwa-install-copy">
                            <strong>
                              <i
                                className="fa-solid fa-mobile-screen-button"
                                aria-hidden="true"
                              />{" "}
                              Install Ownify App
                            </strong>
                            <span>
                              Install on your phone or desktop for instant
                              offline music playback.
                            </span>
                          </div>
                          <button
                            type="button"
                            className="pwa-install-btn"
                            onClick={() => void handleInstallApp()}
                          >
                            <i
                              className="fa-solid fa-download"
                              aria-hidden="true"
                            />{" "}
                            Install
                          </button>
                          {showIosInstallTip && (
                            <p className="pwa-ios-tip" role="status">
                              In Safari, tap{" "}
                              <i
                                className="fa-solid fa-arrow-up-from-bracket"
                                aria-hidden="true"
                              />{" "}
                              <strong>Share</strong> then{" "}
                              <strong>Add to Home Screen</strong>.
                            </p>
                          )}
                        </section>
                      )}

                    <p className="eyebrow">
                      YOUR MUSIC. YOUR DEVICE &amp; CLOUD.
                    </p>
                    <h1 id="connect-heading">
                      Bring your library
                      <br />
                      <span>to life.</span>
                    </h1>
                    <p className="connect-copy">
                      Open an offline local folder (including nested subfolders)
                      on your phone or desktop, or connect a local path or cloud
                      link.
                    </p>

                    <ul
                      className="connect-highlights"
                      aria-label="Supported features"
                    >
                      <li>
                        <i
                          className="fa-solid fa-hard-drive"
                          aria-hidden="true"
                        />{" "}
                        100% offline local folders
                      </li>
                      <li>
                        <i
                          className="fa-solid fa-folder-tree"
                          aria-hidden="true"
                        />{" "}
                        Nested subfolder browsing
                      </li>
                      <li>
                        <i className="fa-solid fa-cloud" aria-hidden="true" />{" "}
                        Cloud drive streaming
                      </li>
                    </ul>

                    <div
                      className="provider-row"
                      aria-label="Supported sources"
                    >
                      <span>Works with</span>
                      <strong>Local Folders</strong>
                      <i aria-hidden="true" /> <strong>Google Drive</strong>
                      <i aria-hidden="true" /> <strong>OneDrive</strong>
                      <i aria-hidden="true" /> <strong>Mega</strong>
                    </div>
                  </div>

                  <div className="connect-panel">
                    <section
                      className="local-connect-box"
                      aria-labelledby="local-connect-heading"
                      aria-busy={isLoadingLocal}
                    >
                      <div className="local-connect-header">
                        <h2 id="local-connect-heading">
                          <i
                            className="fa-solid fa-folder-open"
                            aria-hidden="true"
                          />{" "}
                          Offline local folder
                        </h2>
                        <span className="local-connect-tag">
                          Mobile &amp; Desktop
                        </span>
                      </div>
                      <p className="local-connect-desc">
                        Works 100% offline. Scan local folders or import songs
                        from iCloud Drive, Google Drive, OneDrive, Dropbox, and
                        other Drive apps via the system picker.
                      </p>
                      <div className="local-connect-actions">
                        <button
                          type="button"
                          className="local-folder-btn"
                          disabled={isLoadingLocal}
                          onClick={() => void handlePickLocalFolder()}
                        >
                          <i
                            aria-hidden="true"
                            className={
                              isLoadingLocal
                                ? "fa-solid fa-spinner fa-spin"
                                : "fa-solid fa-folder-tree"
                            }
                          />
                          {isLoadingLocal
                            ? "Scanning nested folders…"
                            : "Open local folder"}
                        </button>
                        <button
                          type="button"
                          className="local-files-btn"
                          disabled={isLoadingLocal}
                          onClick={() => {
                            localPickAppendRef.current = false;
                            filesInputRef.current?.click();
                          }}
                        >
                          <i
                            className="fa-solid fa-cloud-arrow-down"
                            aria-hidden="true"
                          />{" "}
                          Files / Drive apps
                        </button>
                      </div>

                      {localPermissionPrompt && (
                        <div
                          className="local-permission-banner"
                          role="status"
                          aria-live="polite"
                        >
                          <div>
                            <strong>
                              Reopen “{localPermissionPrompt.label}”
                            </strong>
                            <span>
                              Tap once to grant offline read access to your
                              saved folder.
                            </span>
                          </div>
                          <button
                            type="button"
                            className="local-folder-btn local-reopen-btn"
                            onClick={() =>
                              void handleReopenSavedLocal(
                                localPermissionPrompt.id,
                                true,
                              )
                            }
                          >
                            <i
                              className="fa-solid fa-unlock"
                              aria-hidden="true"
                            />{" "}
                            Reopen folder
                          </button>
                        </div>
                      )}
                    </section>

                    <div className="connect-divider" aria-hidden="true">
                      <span>or stream from cloud</span>
                    </div>

                    <button
                      type="button"
                      className="gdrive-connect-btn"
                      disabled={isScanningDrive}
                      onClick={() => openGoogleDriveSheet(false)}
                    >
                      <span className="gdrive-connect-icon" aria-hidden="true">
                        <span className="google-g">G</span>
                      </span>
                      <span className="gdrive-connect-copy">
                        <strong>
                          {isScanningDrive
                            ? "Scanning your Google Drive…"
                            : "Connect with Google Drive"}
                        </strong>
                        <small>
                          {isScanningDrive
                            ? "Finding all audio files and folders"
                            : "Sign in for all audio, or paste a shared link"}
                        </small>
                      </span>
                      <i
                        className={
                          isScanningDrive
                            ? "fa-solid fa-spinner fa-spin gdrive-connect-arrow"
                            : "fa-solid fa-arrow-right gdrive-connect-arrow"
                        }
                        aria-hidden="true"
                      />
                    </button>

                    <button
                      type="button"
                      className="other-providers-toggle"
                      aria-expanded={showOtherProviders}
                      onClick={() => setShowOtherProviders((prev) => !prev)}
                    >
                      <span>
                        <i className="fa-solid fa-link" aria-hidden="true" />{" "}
                        Other cloud or server path (OneDrive, Mega, local)
                      </span>
                      <i
                        className={`fa-solid fa-chevron-${showOtherProviders ? "up" : "down"}`}
                        aria-hidden="true"
                      />
                    </button>

                    {showOtherProviders && (
                      <form
                        className="connect-form other-providers-form"
                        noValidate
                        onSubmit={(event) => {
                          event.preventDefault();
                          void addSource({ url: linkInput, shareUrl: linkInput });
                        }}
                      >
                        <label htmlFor="library-link">
                          Local folder path or cloud link
                        </label>
                        <div className={`input-wrap${error ? " has-error" : ""}`}>
                          <span className="input-icon" aria-hidden="true">
                            <i className="fa-solid fa-arrow-up-right-from-square" />
                          </span>
                          <input
                            id="library-link"
                            type="text"
                            autoComplete="url"
                            autoCapitalize="none"
                            autoCorrect="off"
                            spellCheck={false}
                            aria-describedby="library-link-hint"
                            aria-invalid={Boolean(error)}
                            value={linkInput}
                            onChange={(event) => setLinkInput(event.target.value)}
                            placeholder="D:\Music, /home/user/Music, or OneDrive / Mega / Drive link"
                          />
                          {linkInput && (
                            <button
                              type="button"
                              className="input-clear-btn"
                              aria-label="Clear path or link"
                              title="Clear"
                              onClick={() => setLinkInput("")}
                            >
                              <i
                                className="fa-solid fa-xmark"
                                aria-hidden="true"
                              />
                            </button>
                          )}
                        </div>
                        <p id="library-link-hint" className="input-hint">
                          Paste a shared OneDrive, Mega, or Google Drive folder
                          URL, or a local server folder path.
                        </p>
                        <button className="primary-button" type="submit">
                          <span>Connect library</span>
                          <i
                            className="fa-solid fa-arrow-right"
                            aria-hidden="true"
                          />
                        </button>
                      </form>
                    )}

                    {authNotice && (
                      <p
                        className="auth-notice-banner"
                        role="status"
                        aria-live="polite"
                      >
                        <i
                          className="fa-solid fa-circle-check"
                          aria-hidden="true"
                        />{" "}
                        <span>{authNotice}</span>
                      </p>
                    )}

                    {error && (
                      <p
                        className="error-message"
                        role="alert"
                        aria-live="polite"
                      >
                        <i
                          className="fa-solid fa-circle-exclamation"
                          aria-hidden="true"
                        />{" "}
                        <span>{error}</span>
                      </p>
                    )}

                    {authRequired && (
                      <section
                        className="google-auth-panel"
                        aria-live="polite"
                        aria-label="Google sign-in required"
                      >
                        <div>
                          <strong>This folder is private</strong>
                          <span>
                            Sign in with Google to grant Ownify access.
                          </span>
                        </div>
                        <button
                          type="button"
                          className="google-button"
                          onClick={() => void signInWithGoogle()}
                        >
                          <span className="google-g" aria-hidden="true">
                            G
                          </span>{" "}
                          Sign in with Google
                        </button>
                      </section>
                    )}

                    {savedLocalLibraries.length > 0 && (
                      <section
                        className="recent-connections"
                        aria-labelledby="saved-offline-heading"
                      >
                        <div className="recent-heading">
                          <h2 id="saved-offline-heading">
                            Saved offline folders
                          </h2>
                          <small>Works without internet</small>
                        </div>
                        <ul className="recent-list">
                          {savedLocalLibraries.map((lib) => (
                            <li className="local-saved-row" key={lib.id}>
                              <button
                                type="button"
                                className="recent-connection"
                                onClick={() =>
                                  void handleReopenSavedLocal(lib.id, true)
                                }
                              >
                                <span
                                  className="recent-icon"
                                  aria-hidden="true"
                                >
                                  <i className="fa-solid fa-folder" />
                                </span>
                                <span className="recent-link">{lib.label}</span>
                                <span className="local-saved-meta">
                                  {lib.trackCount} songs
                                </span>
                                <span
                                  className="recent-arrow"
                                  aria-hidden="true"
                                >
                                  <i className="fa-solid fa-arrow-right" />
                                </span>
                              </button>
                              <button
                                type="button"
                                className="local-saved-remove"
                                title={`Remove ${lib.label}`}
                                aria-label={`Remove ${lib.label} from saved folders`}
                                onClick={() =>
                                  void handleRemoveSavedLocal(lib.id)
                                }
                              >
                                <i
                                  className="fa-solid fa-xmark"
                                  aria-hidden="true"
                                />
                              </button>
                            </li>
                          ))}
                        </ul>
                      </section>
                    )}

                    {connectionHistory.length > 0 && (
                      <section
                        className="recent-connections"
                        aria-labelledby="recent-connections-heading"
                      >
                        <div className="recent-heading">
                          <h2 id="recent-connections-heading">
                            Recent connections
                          </h2>
                          <div className="recent-heading-actions">
                            <small>Saved on this device</small>
                            <button
                              type="button"
                              className="recent-clear-btn"
                              onClick={handleClearRecentConnections}
                              aria-label="Clear all recent connections"
                              title="Clear all recent connections"
                            >
                              Clear all
                            </button>
                          </div>
                        </div>
                        <ul className="recent-list">
                          {connectionHistory.map((connection) => (
                            <li
                              className="local-saved-row"
                              key={connection.url}
                            >
                              <button
                                type="button"
                                className="recent-connection"
                                onClick={() => reconnect(connection.url)}
                              >
                                <span
                                  className="recent-icon"
                                  aria-hidden="true"
                                >
                                  <i className="fa-solid fa-arrow-up-right-from-square" />
                                </span>
                                <span className="recent-link">
                                  {connection.url === ALL_DRIVE_SENTINEL
                                    ? "Google Drive (All audio)"
                                    : connection.url}
                                </span>
                                <span
                                  className="recent-arrow"
                                  aria-hidden="true"
                                >
                                  <i className="fa-solid fa-arrow-right" />
                                </span>
                              </button>
                              <button
                                type="button"
                                className="local-saved-remove"
                                title={`Remove ${connection.url}`}
                                aria-label={`Remove ${connection.url} from recent connections`}
                                onClick={() =>
                                  handleRemoveRecentConnection(connection.url)
                                }
                              >
                                <i
                                  className="fa-solid fa-xmark"
                                  aria-hidden="true"
                                />
                              </button>
                            </li>
                          ))}
                        </ul>
                      </section>
                    )}
                  </div>
                </section>
              </main>
            )
          }
        />
        <Route
          path="/*"
          element={
            !sourceId ? (
              <Navigate to="/login" replace />
            ) : (
              <div
                className={`app-shell ${isPlayerMinimized ? "player-minimized" : ""}`}
                onTouchStart={captureTouchStart}
                onTouchEnd={(e) => {
                  const delta = readTouchDelta(e);
                  if (!delta || delta.isRange) return;
                  if (
                    !mobileSidebarOpen &&
                    delta.startX < 28 &&
                    delta.dx > 55 &&
                    Math.abs(delta.dx) > Math.abs(delta.dy) * 1.4
                  ) {
                    setMobileSidebarOpen(true);
                  } else if (
                    mobileSidebarOpen &&
                    delta.dx < -55 &&
                    Math.abs(delta.dx) > Math.abs(delta.dy) * 1.4
                  ) {
                    setMobileSidebarOpen(false);
                  }
                }}
              >
                <div className="app-body">
                  <div
                    className={`mobile-overlay ${mobileSidebarOpen ? "open" : ""}`}
                    onClick={() => setMobileSidebarOpen(false)}
                  />
                  <aside
                    className={`sidebar ${mobileSidebarOpen ? "mobile-open" : ""}`}
                  >
                    <div className="sidebar-brand">
                      <img
                        src="/ownify-favicon.svg"
                        alt="Ownify"
                        className="brand-mark small"
                      />
                      <span>Ownify</span>
                      <button
                        className="sidebar-close-btn"
                        onClick={() => setMobileSidebarOpen(false)}
                        aria-label="Close sidebar"
                      >
                        <i className="fa-solid fa-xmark" />
                      </button>
                    </div>
                    <nav className="main-nav" aria-label="Main navigation">
                      <button
                        onClick={() => disconnectLibrary()}
                        className="nav-item"
                      >
                        <i className="fa-solid fa-house" /> Home
                      </button>
                      {/* <button className="nav-item">
            <i className="fa-solid fa-compass" /> Browse
          </button> */}
                      {/* <button className="nav-item">
                    <i className="fa-solid fa-music" /> Your library
                  </button> */}
                    </nav>
                    <div className="sidebar-section">
                      <div className="sidebar-section-header">
                        <p className="sidebar-label">Your collection</p>
                        {/* {tracks.length > 0 && !reorderMode && (
              <button
                className="reorder-toggle-btn"
                onClick={enterReorderMode}
                title="Reorder libraries &amp; playlists"
                aria-label="Reorder libraries"
              >
                <i className="fa-solid fa-arrows-up-down" />
              </button>
            )} */}
                      </div>

                      <button
                        className={`playlist-item ${selectedView === "all" ? "selected" : ""}`}
                        onClick={() => {
                          setSelectedView("all");
                          setMobileSidebarOpen(false);
                        }}
                      >
                        <span className="playlist-cover cover-blue">
                          <i className="fa-solid fa-music" />
                        </span>
                        <span>All songs</span>
                        <b>{tracks.length}</b>
                      </button>
                      <button
                        className={`playlist-item ${selectedView === "liked" ? "selected" : ""}`}
                        onClick={() => {
                          setSelectedView("liked");
                          setMobileSidebarOpen(false);
                        }}
                      >
                        <span className="playlist-cover cover-coral">
                          <i className="fa-solid fa-heart" />
                        </span>
                        <span>Favourites</span>
                        <b>{likedInLibraryCount}</b>
                      </button>
                      <button
                        className={`playlist-item ${selectedView === "recent" ? "selected" : ""}`}
                        onClick={() => {
                          setSelectedView("recent");
                          setMobileSidebarOpen(false);
                        }}
                      >
                        <span className="playlist-cover cover-blue">
                          <i className="fa-solid fa-clock-rotate-left" />
                        </span>
                        <span>Recently played</span>
                        <b>{recentTrackIds.filter((id) => tracks.some((t) => t.providerFileId === id)).length}</b>
                      </button>
                      <button
                        className={`playlist-item ${selectedView === "local" ? "selected" : ""}`}
                        onClick={() => {
                          setSelectedView("local");
                          setMobileSidebarOpen(false);
                        }}
                      >
                        <span className="playlist-cover cover-blue">
                          <i className="fa-solid fa-hard-drive" />
                        </span>
                        <span>Local music</span>
                        <b>{tracks.filter((t) => Boolean(t.localSessionId)).length}</b>
                      </button>
                      <button
                        className={`playlist-item ${selectedView === "drive" ? "selected" : ""}`}
                        onClick={() => {
                          setSelectedView("drive");
                          setMobileSidebarOpen(false);
                        }}
                      >
                        <span className="playlist-cover cover-blue">
                          <i className="fa-brands fa-google-drive" />
                        </span>
                        <span>Google Drive</span>
                        <b>{tracks.filter((t) => !t.localSessionId && !t.remoteUnifiedTrackId).length}</b>
                      </button>
                      {remotePcTrackCount > 0 && (
                        <button
                          className={`playlist-item ${selectedView === "remote" ? "selected" : ""}`}
                          onClick={() => {
                            setSelectedView("remote");
                            setMobileSidebarOpen(false);
                            void syncRemotePcLibraryIntoPlayer();
                          }}
                        >
                          <span className="playlist-cover cover-blue">
                            <i className="fa-solid fa-desktop" />
                          </span>
                          <span>Remote PCs</span>
                          <b>{remotePcTrackCount}</b>
                        </button>
                      )}

                      {/* ── Auto-libraries ── */}
                      <div className="sidebar-sublabel-row">
                        <p className="sidebar-sublabel">Libraries</p>
                        <button
                          type="button"
                          className="sidebar-add-lib-btn"
                          onClick={() => {
                            setAddSourceError(null);
                            setInsidePathInput("");
                            setShowAddSourceModal(true);
                            setMobileSidebarOpen(false);
                          }}
                          title="Add folder or path"
                          aria-label="Add folder or path"
                        >
                          <i className="fa-solid fa-plus" aria-hidden="true" />{" "}
                          Add
                        </button>
                      </div>
                      {visibleAutoLibs.length > 0 && (
                        <>
                          {visibleAutoLibs.map((libKey, index) => {
                            const displayName = libDisplayName(libKey);
                            const viewKey = `auto:${libKey}`;
                            const count =
                              libKey === "__misc__"
                                ? tracks.filter((t) => !t.folderPath).length
                                : tracks.filter((t) => t.folderPath === libKey)
                                    .length;
                            const isSelected = selectedView === viewKey;
                            const isRenaming = renamingId === `auto:${libKey}`;
                            const optionsOpen =
                              openSidebarOptionsId === `auto:${libKey}`;
                            const isDragging =
                              sidebarDragKey === `auto:${libKey}`;
                            return (
                              <div
                                key={libKey}
                                className={`playlist-item-wrap${isSelected && !reorderMode ? " selected" : ""}${isDragging ? " is-dragging" : ""}`}
                                draggable={reorderMode}
                                onDragStart={
                                  reorderMode
                                    ? (e) => {
                                        e.dataTransfer.setData(
                                          "text/plain",
                                          `auto:${libKey}`,
                                        );
                                        setSidebarDragKey(`auto:${libKey}`);
                                      }
                                    : undefined
                                }
                                onDragOver={
                                  reorderMode
                                    ? (e) => e.preventDefault()
                                    : undefined
                                }
                                onDrop={
                                  reorderMode
                                    ? (e) => {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        const draggedKey =
                                          e.dataTransfer.getData(
                                            "text/plain",
                                          ) || sidebarDragKey;
                                        if (draggedKey?.startsWith("auto:"))
                                          reorderSidebarAutoLib(
                                            draggedKey.slice(5),
                                            libKey,
                                          );
                                        setSidebarDragKey(null);
                                      }
                                    : undefined
                                }
                                onDragEnd={
                                  reorderMode
                                    ? () => setSidebarDragKey(null)
                                    : undefined
                                }
                              >
                                {reorderMode && (
                                  <div
                                    className="sidebar-reorder-controls"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    <span
                                      className="sidebar-grip"
                                      title="Drag to reorder"
                                    >
                                      <i className="fa-solid fa-grip-vertical" />
                                    </span>
                                    <div className="sidebar-move-buttons">
                                      <button
                                        type="button"
                                        className="track-move-btn"
                                        disabled={index === 0}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          moveSidebarAutoLib(libKey, "up");
                                        }}
                                        title="Move up"
                                        aria-label="Move up"
                                      >
                                        <i className="fa-solid fa-chevron-up" />
                                      </button>
                                      <button
                                        type="button"
                                        className="track-move-btn"
                                        disabled={
                                          index === visibleAutoLibs.length - 1
                                        }
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          moveSidebarAutoLib(libKey, "down");
                                        }}
                                        title="Move down"
                                        aria-label="Move down"
                                      >
                                        <i className="fa-solid fa-chevron-down" />
                                      </button>
                                    </div>
                                  </div>
                                )}

                                {isRenaming ? (
                                  <div className="sidebar-rename-row">
                                    <span
                                      className={`playlist-cover ${libKey === "__misc__" ? "cover-misc" : "cover-teal"}`}
                                    >
                                      <i
                                        className={
                                          libKey === "__misc__"
                                            ? "fa-solid fa-layer-group"
                                            : "fa-solid fa-folder"
                                        }
                                      />
                                    </span>
                                    <input
                                      className="sidebar-rename-input"
                                      autoFocus
                                      value={renameValue}
                                      onChange={(e) =>
                                        setRenameValue(e.target.value)
                                      }
                                      onBlur={commitRename}
                                      onKeyDown={(e) => {
                                        if (e.key === "Enter") commitRename();
                                        if (e.key === "Escape")
                                          setRenamingId(null);
                                      }}
                                    />
                                    <button
                                      className="rename-commit-btn"
                                      onClick={commitRename}
                                      aria-label="Confirm rename"
                                    >
                                      <i className="fa-solid fa-check" />
                                    </button>
                                  </div>
                                ) : (
                                  <button
                                    className={`playlist-item auto-lib-item${isSelected && !reorderMode ? " selected" : ""}`}
                                    onClick={() => {
                                      setSelectedView(viewKey);
                                      setMobileSidebarOpen(false);
                                    }}
                                  >
                                    <span
                                      className={`playlist-cover ${libKey === "__misc__" ? "cover-misc" : "cover-teal"}`}
                                    >
                                      <i
                                        className={
                                          libKey === "__misc__"
                                            ? "fa-solid fa-layer-group"
                                            : "fa-solid fa-folder"
                                        }
                                      />
                                    </span>
                                    <span
                                      className="auto-lib-name"
                                      title={
                                        libKey === "__misc__"
                                          ? "Root folder"
                                          : libKey
                                      }
                                    >
                                      {displayName}
                                    </span>
                                    <b>{count}</b>
                                  </button>
                                )}

                                {!reorderMode && !isRenaming && (
                                  <div
                                    className="sidebar-item-options"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    <button
                                      className={`lib-options-btn${optionsOpen ? " open" : ""}`}
                                      onClick={() =>
                                        setOpenSidebarOptionsId(
                                          optionsOpen ? null : `auto:${libKey}`,
                                        )
                                      }
                                      aria-label={`Options for ${displayName}`}
                                      aria-haspopup="true"
                                      aria-expanded={optionsOpen}
                                    >
                                      <i className="fa-solid fa-ellipsis-vertical" />
                                    </button>
                                    {optionsOpen && (
                                      <>
                                        <div
                                          style={{
                                            position: "fixed",
                                            inset: 0,
                                            zIndex: 19,
                                          }}
                                          onClick={() =>
                                            setOpenSidebarOptionsId(null)
                                          }
                                        />
                                        <div
                                          className="sidebar-options-popover"
                                          role="menu"
                                        >
                                          <button
                                            className="sidebar-options-item"
                                            role="menuitem"
                                            onClick={() =>
                                              startRename(
                                                `auto:${libKey}`,
                                                displayName,
                                              )
                                            }
                                          >
                                            <i className="fa-solid fa-pencil" />{" "}
                                            Rename
                                          </button>
                                          <div className="sidebar-options-divider" />
                                          <button
                                            className="sidebar-options-item danger"
                                            role="menuitem"
                                            onClick={() => {
                                              removeAutoLibrary(libKey);
                                              setOpenSidebarOptionsId(null);
                                            }}
                                          >
                                            <i className="fa-solid fa-trash-can" />{" "}
                                            Remove
                                          </button>
                                        </div>
                                      </>
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </>
                      )}

                      {/* ── User playlists ── */}
                      {(reorderMode ? pendingPlaylists : playlists).length >
                        0 && <p className="sidebar-sublabel">Playlists</p>}
                      {(reorderMode ? pendingPlaylists : playlists).map(
                        (playlist, index) => {
                          const isSelected = selectedView === playlist.id;
                          const isRenaming =
                            renamingId === `playlist:${playlist.id}`;
                          const optionsOpen =
                            openSidebarOptionsId === `playlist:${playlist.id}`;
                          const isDragging =
                            sidebarDragKey === `playlist:${playlist.id}`;
                          return (
                            <div
                              key={playlist.id}
                              className={`playlist-item-wrap${isSelected && !reorderMode ? " selected" : ""}${isDragging ? " is-dragging" : ""}`}
                              draggable={reorderMode}
                              onDragStart={
                                reorderMode
                                  ? (e) => {
                                      e.dataTransfer.setData(
                                        "text/plain",
                                        `playlist:${playlist.id}`,
                                      );
                                      setSidebarDragKey(
                                        `playlist:${playlist.id}`,
                                      );
                                    }
                                  : undefined
                              }
                              onDragOver={
                                reorderMode
                                  ? (e) => e.preventDefault()
                                  : undefined
                              }
                              onDrop={
                                reorderMode
                                  ? (e) => {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      const draggedKey =
                                        e.dataTransfer.getData("text/plain") ||
                                        sidebarDragKey;
                                      if (draggedKey?.startsWith("playlist:"))
                                        reorderSidebarPlaylist(
                                          draggedKey.slice(9),
                                          playlist.id,
                                        );
                                      setSidebarDragKey(null);
                                    }
                                  : undefined
                              }
                              onDragEnd={
                                reorderMode
                                  ? () => setSidebarDragKey(null)
                                  : undefined
                              }
                            >
                              {reorderMode && (
                                <div
                                  className="sidebar-reorder-controls"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <span
                                    className="sidebar-grip"
                                    title="Drag to reorder"
                                  >
                                    <i className="fa-solid fa-grip-vertical" />
                                  </span>
                                  <div className="sidebar-move-buttons">
                                    <button
                                      type="button"
                                      className="track-move-btn"
                                      disabled={index === 0}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        moveSidebarPlaylist(playlist.id, "up");
                                      }}
                                      title="Move up"
                                      aria-label="Move up"
                                    >
                                      <i className="fa-solid fa-chevron-up" />
                                    </button>
                                    <button
                                      type="button"
                                      className="track-move-btn"
                                      disabled={
                                        index ===
                                        (reorderMode
                                          ? pendingPlaylists
                                          : playlists
                                        ).length -
                                          1
                                      }
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        moveSidebarPlaylist(
                                          playlist.id,
                                          "down",
                                        );
                                      }}
                                      title="Move down"
                                      aria-label="Move down"
                                    >
                                      <i className="fa-solid fa-chevron-down" />
                                    </button>
                                  </div>
                                </div>
                              )}

                              {isRenaming ? (
                                <div className="sidebar-rename-row">
                                  <span className="playlist-cover cover-violet">
                                    <i className="fa-solid fa-list" />
                                  </span>
                                  <input
                                    className="sidebar-rename-input"
                                    autoFocus
                                    value={renameValue}
                                    onChange={(e) =>
                                      setRenameValue(e.target.value)
                                    }
                                    onBlur={commitRename}
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter") commitRename();
                                      if (e.key === "Escape")
                                        setRenamingId(null);
                                    }}
                                  />
                                  <button
                                    className="rename-commit-btn"
                                    onClick={commitRename}
                                    aria-label="Confirm rename"
                                  >
                                    <i className="fa-solid fa-check" />
                                  </button>
                                </div>
                              ) : (
                                <button
                                  className={`playlist-item auto-lib-item${isSelected && !reorderMode ? " selected" : ""}`}
                                  onClick={() => {
                                    setSelectedView(playlist.id);
                                    setMobileSidebarOpen(false);
                                  }}
                                >
                                  <span className="playlist-cover cover-violet">
                                    <i className="fa-solid fa-list" />
                                  </span>
                                  <span className="auto-lib-name">
                                    {playlist.name}
                                  </span>
                                  <b>
                                    {
                                      playlist.trackIds.filter((id) =>
                                        trackIdSet.has(id),
                                      ).length
                                    }
                                  </b>
                                </button>
                              )}

                              {!reorderMode && !isRenaming && (
                                <div
                                  className="sidebar-item-options"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <button
                                    className={`lib-options-btn${optionsOpen ? " open" : ""}`}
                                    onClick={() =>
                                      setOpenSidebarOptionsId(
                                        optionsOpen
                                          ? null
                                          : `playlist:${playlist.id}`,
                                      )
                                    }
                                    aria-label={`Options for ${playlist.name}`}
                                    aria-haspopup="true"
                                    aria-expanded={optionsOpen}
                                  >
                                    <i className="fa-solid fa-ellipsis-vertical" />
                                  </button>
                                  {optionsOpen && (
                                    <>
                                      <div
                                        style={{
                                          position: "fixed",
                                          inset: 0,
                                          zIndex: 19,
                                        }}
                                        onClick={() =>
                                          setOpenSidebarOptionsId(null)
                                        }
                                      />
                                      <div
                                        className="sidebar-options-popover"
                                        role="menu"
                                      >
                                        <button
                                          className="sidebar-options-item"
                                          role="menuitem"
                                          onClick={() =>
                                            startRename(
                                              `playlist:${playlist.id}`,
                                              playlist.name,
                                            )
                                          }
                                        >
                                          <i className="fa-solid fa-pencil" />{" "}
                                          Rename
                                        </button>
                                        <div className="sidebar-options-divider" />
                                        <button
                                          className="sidebar-options-item danger"
                                          role="menuitem"
                                          onClick={() =>
                                            deletePlaylist(playlist.id)
                                          }
                                        >
                                          <i className="fa-solid fa-trash-can" />{" "}
                                          Delete
                                        </button>
                                      </div>
                                    </>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        },
                      )}

                      {!reorderMode && (
                        <button
                          className="playlist-item new-playlist-button"
                          onClick={() => openPlaylistModal()}
                        >
                          <span className="playlist-cover cover-gold">
                            <i className="fa-solid fa-plus" />
                          </span>
                          <span>New playlist</span>
                        </button>
                      )}

                      {reorderMode && (
                        <div className="reorder-actions">
                          <button
                            className="reorder-cancel-btn"
                            onClick={() => setReorderMode(false)}
                          >
                            Cancel
                          </button>
                          <button
                            className="reorder-save-btn"
                            onClick={saveReorder}
                          >
                            <i className="fa-solid fa-check" /> Save order
                          </button>
                        </div>
                      )}
                    </div>
                    <div className="sidebar-footer">
                      <div>
                        <span className="status-dot" />{" "}
                        {loadedSources.length > 1
                          ? `${loadedSources.length} folders connected`
                          : localSession
                            ? `Offline folder: ${localSession.label}`
                            : isLocalMode
                              ? "Local path connected"
                              : "Library connected"}
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={showBanner}
                        className={`sidebar-switch-btn sidebar-toggle-btn ${showBanner ? "is-on" : ""}`}
                        onClick={toggleBanner}
                      >
                        <span className="sidebar-toggle-label">
                          <i className="fa-regular fa-image" /> Show banner
                        </span>
                        <span
                          className="sidebar-toggle-track"
                          aria-hidden="true"
                        >
                          <span className="sidebar-toggle-thumb" />
                        </span>
                      </button>
                      {(sourceKey === ALL_DRIVE_SENTINEL ||
                        /drive\.google\.com/i.test(sourceKey)) && (
                        <button
                          type="button"
                          className="sidebar-switch-btn"
                          disabled={isResyncing}
                          onClick={() => {
                            void handleResyncDrive();
                          }}
                        >
                          <i
                            className={`fa-solid ${isResyncing ? "fa-spinner fa-spin" : "fa-arrows-rotate"}`}
                          />{" "}
                          {isResyncing ? "Syncing Drive…" : "Sync Google Drive"}
                        </button>
                      )}
                      <button
                        type="button"
                        className="sidebar-switch-btn"
                        onClick={() => {
                          setEcosystemTab("account");
                          setShowEcosystemDrawer(true);
                          setMobileSidebarOpen(false);
                        }}
                      >
                        <i className="fa-solid fa-user" /> Ownify account
                      </button>
                      <button
                        type="button"
                        className="sidebar-switch-btn"
                        onClick={() => {
                          setEcosystemTab("library");
                          setShowEcosystemDrawer(true);
                          setMobileSidebarOpen(false);
                        }}
                      >
                        <i className="fa-solid fa-compact-disc" /> Unified library
                      </button>
                      <button
                        type="button"
                        className="sidebar-switch-btn"
                        onClick={() => {
                          setEcosystemTab("devices");
                          setShowEcosystemDrawer(true);
                          setMobileSidebarOpen(false);
                        }}
                      >
                        <i className="fa-solid fa-laptop" /> Devices
                      </button>
                      <button
                        type="button"
                        className="sidebar-switch-btn"
                        onClick={() => {
                          setEcosystemTab("sources");
                          setShowEcosystemDrawer(true);
                          setMobileSidebarOpen(false);
                        }}
                      >
                        <i className="fa-solid fa-cloud" /> Connected sources
                      </button>
                      <button
                        type="button"
                        className="sidebar-switch-btn"
                        onClick={() => {
                          setEcosystemTab("settings");
                          setShowEcosystemDrawer(true);
                          setMobileSidebarOpen(false);
                        }}
                      >
                        <i className="fa-solid fa-gear" /> Settings
                      </button>
                      <button
                        type="button"
                        className="sidebar-switch-btn sidebar-add-source-btn"
                        onClick={() => {
                          setAddSourceError(null);
                          setInsidePathInput("");
                          setShowAddSourceModal(true);
                          setMobileSidebarOpen(false);
                        }}
                      >
                        <i className="fa-solid fa-folder-plus" /> Add folder /
                        path
                      </button>
                      <button
                        type="button"
                        className="sidebar-switch-btn"
                        onClick={() => {
                          setMobileSidebarOpen(false);
                          disconnectLibrary({
                            notice: hasGoogleAuth
                              ? "Signed out of Ownify."
                              : undefined,
                          });
                        }}
                      >
                        <i className="fa-solid fa-arrow-right-from-bracket" />{" "}
                        {hasGoogleAuth
                          ? "Log out / switch"
                          : "Switch / disconnect"}
                      </button>
                      {hasGoogleAuth && (
                        <button
                          type="button"
                          className="sidebar-switch-btn sidebar-revoke-btn"
                          onClick={() => {
                            setMobileSidebarOpen(false);
                            setShowRevokeModal(true);
                          }}
                        >
                          <i className="fa-solid fa-shield-halved" /> Remove
                          Drive access
                        </button>
                      )}
                      {!isAppInstalled &&
                        (deferredInstallPrompt || isIosBrowser) && (
                          <button
                            type="button"
                            className="sidebar-switch-btn sidebar-install-btn"
                            onClick={() => void handleInstallApp()}
                          >
                            <i className="fa-solid fa-download" /> Install app
                          </button>
                        )}
                    </div>
                  </aside>

                  <main className="content-area">
                    <header className="topbar">
                      <button
                        className="hamburger-btn"
                        onClick={() => setMobileSidebarOpen(true)}
                        aria-label="Open sidebar"
                      >
                        <i className="fa-solid fa-bars" />
                      </button>
                      <span className="topbar-mobile-brand">
                        <img
                          src="/ownify-favicon.svg"
                          alt="Ownify"
                          className="brand-mark small"
                        />
                        <span>Ownify</span>
                      </span>
                      <div className="search-box">
                        <i className="fa-solid fa-magnifying-glass" />
                        <input
                          value={query}
                          onChange={(event) => setQuery(event.target.value)}
                          placeholder="Search your library"
                        />
                      </div>
                      <Link
                        to="/profile"
                        className="topbar-avatar"
                        aria-label="Profile"
                      >
                        {userProfile?.picture ? (
                          <img
                            src={userProfile.picture}
                            alt="Avatar"
                            style={{
                              width: "100%",
                              height: "100%",
                              borderRadius: "50%",
                              objectFit: "cover",
                            }}
                          />
                        ) : (
                          "N"
                        )}
                      </Link>
                    </header>

                    <Routes>
                      <Route
                        path="/profile"
                        element={
                          <div className="profile-view">
                            <Link
                              to="/player"
                              className="profile-back-btn"
                              aria-label="Back to player"
                            >
                              <i className="fa-solid fa-arrow-left" />
                            </Link>
                            <div
                              className="profile-avatar-large"
                              style={
                                userProfile?.picture
                                  ? { background: "none" }
                                  : undefined
                              }
                            >
                              {userProfile?.picture ? (
                                <img
                                  src={userProfile.picture}
                                  alt="Avatar"
                                  style={{
                                    width: "100%",
                                    height: "100%",
                                    borderRadius: "50%",
                                    objectFit: "cover",
                                  }}
                                />
                              ) : (
                                "N"
                              )}
                            </div>
                            <h2>
                              {userProfile?.name ||
                                (localSession
                                  ? localSession.label
                                  : "Your Profile")}
                            </h2>
                            <p>
                              {userProfile?.email ||
                                (localSession
                                  ? "Offline local folder on this device"
                                  : sourceKey === ALL_DRIVE_SENTINEL
                                    ? "Connected via Google Drive (All audio)"
                                    : `Connected via: ${sourceKey}`)}
                            </p>
                            <div className="profile-stats">
                              <div className="stat-box">
                                <strong>{tracks.length}</strong>
                                <span>Tracks Loaded</span>
                              </div>
                              <div className="stat-box">
                                <strong>{playlists.length}</strong>
                                <span>Playlists</span>
                              </div>
                            </div>
                            <button
                              className="logout-btn"
                              onClick={() =>
                                disconnectLibrary({
                                  notice: hasGoogleAuth
                                    ? "Signed out of Ownify."
                                    : undefined,
                                })
                              }
                            >
                              <i className="fa-solid fa-arrow-right-from-bracket" />{" "}
                              {localSession
                                ? "Switch / Disconnect Folder"
                                : "Log out"}
                            </button>

                            {hasGoogleAuth && (
                              <section
                                className="profile-permissions-card"
                                aria-label="Google Drive permissions"
                              >
                                <div className="profile-permissions-head">
                                  <span className="profile-permissions-status">
                                    <span className="status-dot" /> Google Drive
                                    connected (read-only)
                                  </span>
                                  <p>
                                    Log out only signs out on this device. To
                                    completely remove Ownify&apos;s permission
                                    from your Google Account, revoke access
                                    below.
                                  </p>
                                </div>
                                <div className="profile-permissions-actions">
                                  <button
                                    type="button"
                                    className="revoke-access-btn"
                                    disabled={isRevokingGoogle}
                                    onClick={() => setShowRevokeModal(true)}
                                  >
                                    <i
                                      className={
                                        isRevokingGoogle
                                          ? "fa-solid fa-spinner fa-spin"
                                          : "fa-solid fa-shield-halved"
                                      }
                                      aria-hidden="true"
                                    />{" "}
                                    Remove Google Drive access
                                  </button>
                                  <a
                                    href="https://myaccount.google.com/permissions"
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="manage-google-link"
                                  >
                                    Manage on Google Account{" "}
                                    <i
                                      className="fa-solid fa-arrow-up-right-from-square"
                                      aria-hidden="true"
                                    />
                                  </a>
                                </div>
                              </section>
                            )}
                          </div>
                        }
                      />
                      <Route
                        path="/player"
                        element={
                          <>
                            {showBanner && (
                              <section className="hero-banner">
                                <div>
                                  <p className="eyebrow">
                                    YOUR PERSONAL SOUNDTRACK
                                  </p>
                                  <h1>
                                    Good {getGreeting()}
                                    <span>.</span>
                                  </h1>
                                  <p className="hero-caption">
                                    Pick up where you left off.
                                  </p>
                                </div>
                                <div className="hero-art">
                                  <span>♪</span>
                                  <span>♫</span>
                                  <span>♩</span>
                                </div>
                              </section>
                            )}

                            <section className="library-section">
                              <div className="section-heading">
                                <div>
                                  <p className="eyebrow">IN YOUR LIBRARY</p>
                                  <h2>{viewTitle}</h2>
                                </div>
                                <div className="library-tools">
                                  {trackReorderMode ? (
                                    <>
                                      <button
                                        className="reorder-cancel-btn"
                                        onClick={cancelTrackReorder}
                                      >
                                        Cancel
                                      </button>
                                      <button
                                        className="reorder-save-btn"
                                        onClick={saveTrackReorder}
                                      >
                                        <i className="fa-solid fa-check" /> Save
                                        order
                                      </button>
                                    </>
                                  ) : (
                                    <>
                                      <div className="library-search-box">
                                        <i className="fa-solid fa-magnifying-glass" />
                                        <input
                                          type="search"
                                          value={query}
                                          onChange={(event) =>
                                            setQuery(event.target.value)
                                          }
                                          placeholder="Search songs…"
                                          aria-label="Search songs in this list"
                                        />
                                        {query && (
                                          <button
                                            type="button"
                                            className="library-search-clear"
                                            onClick={() => setQuery("")}
                                            aria-label="Clear song search"
                                            title="Clear search"
                                          >
                                            <i className="fa-solid fa-xmark" />
                                          </button>
                                        )}
                                      </div>
                                      <select
                                        value={sortMode}
                                        onChange={(event) =>
                                          setSortMode(
                                            event.target.value as SortMode,
                                          )
                                        }
                                        aria-label="Sort songs"
                                      >
                                        <option value="custom">
                                          Custom order
                                        </option>
                                        <option value="name-asc">
                                          Name A-Z
                                        </option>
                                        <option value="name-desc">
                                          Name Z-A
                                        </option>
                                      </select>
                                      {sortMode === "custom" &&
                                        visibleTracks.length > 1 && (
                                          <button
                                            className="reorder-trigger-btn"
                                            onClick={enterTrackReorderMode}
                                            title="Reorder songs in this list"
                                            aria-label="Reorder songs"
                                          >
                                            <i className="fa-solid fa-arrows-up-down" />{" "}
                                            Reorder
                                          </button>
                                        )}
                                      {folderBasePrefix !== null &&
                                        (selectedSubfolder !== "" ||
                                          childFolders.length > 0) && (
                                          <button
                                            type="button"
                                            className={`folder-toggle-btn ${showFolderBar || selectedSubfolder ? "active" : ""}`}
                                            onClick={() =>
                                              setShowFolderBar((prev) => !prev)
                                            }
                                            aria-expanded={showFolderBar}
                                            aria-controls="nested-folder-panel"
                                            title={
                                              showFolderBar
                                                ? "Hide folders"
                                                : "Show folders"
                                            }
                                          >
                                            <i
                                              className="fa-solid fa-folder-tree"
                                              aria-hidden="true"
                                            />
                                            <span className="folder-toggle-label">
                                              {selectedSubfolder
                                                ? selectedSubfolder
                                                    .split("/")
                                                    .pop()
                                                : "Folders"}
                                            </span>
                                            {childFolders.length > 0 && (
                                              <span className="folder-toggle-count">
                                                {childFolders.length}
                                              </span>
                                            )}
                                            <i
                                              className={`fa-solid ${showFolderBar ? "fa-chevron-up" : "fa-chevron-down"}`}
                                              aria-hidden="true"
                                            />
                                          </button>
                                        )}
                                      <span
                                        className="track-count"
                                        title={`${songsPerScreen} songs fit per screen`}
                                      >
                                        {visibleTracks.length}{" "}
                                        {visibleTracks.length === 1
                                          ? "song"
                                          : "songs"}
                                        {visibleTracks.length > songsPerScreen
                                          ? ` · ${songsPerScreen}/screen`
                                          : ""}
                                      </span>
                                    </>
                                  )}
                                </div>
                              </div>
                              {error && (
                                <div
                                  className="local-notice-banner"
                                  style={{
                                    borderColor: "rgba(255, 157, 134, 0.45)",
                                    background: "rgba(255, 157, 134, 0.1)",
                                    color: "#ffb8a6",
                                  }}
                                >
                                  <span>
                                    <i className="fa-solid fa-triangle-exclamation" />{" "}
                                    {error}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => setError(null)}
                                    aria-label="Dismiss error"
                                  >
                                    <i className="fa-solid fa-xmark" />
                                  </button>
                                </div>
                              )}

                              {localNotice && (
                                <div className="local-notice-banner">
                                  <span>
                                    <i className="fa-solid fa-circle-info" />{" "}
                                    {localNotice}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => setLocalNotice(null)}
                                    aria-label="Dismiss notice"
                                  >
                                    <i className="fa-solid fa-xmark" />
                                  </button>
                                </div>
                              )}

                              {showFolderBar &&
                                folderBasePrefix !== null &&
                                (selectedSubfolder !== "" ||
                                  childFolders.length > 0) && (
                                  <div
                                    id="nested-folder-panel"
                                    className="nested-folder-bar"
                                  >
                                    <div className="nested-folder-header">
                                      <div className="folder-breadcrumbs">
                                        <button
                                          type="button"
                                          className={`breadcrumb-btn ${!selectedSubfolder ? "active" : ""}`}
                                          onClick={() =>
                                            setSelectedSubfolder("")
                                          }
                                        >
                                          <i className="fa-solid fa-folder-open" />{" "}
                                          {folderBasePrefix === ""
                                            ? localSession?.label ||
                                              "All folders"
                                            : libDisplayName(folderBasePrefix)}
                                        </button>
                                        {selectedSubfolder &&
                                          selectedSubfolder
                                            .split("/")
                                            .slice(folderBasePrefix ? 1 : 0)
                                            .map((segment, idx, arr) => {
                                              const baseParts = folderBasePrefix
                                                ? [folderBasePrefix]
                                                : [];
                                              const targetPath = [
                                                ...baseParts,
                                                ...arr.slice(0, idx + 1),
                                              ].join("/");
                                              const isLast =
                                                idx === arr.length - 1;
                                              return (
                                                <span
                                                  key={targetPath}
                                                  style={{
                                                    display: "inline-flex",
                                                    alignItems: "center",
                                                    gap: "6px",
                                                  }}
                                                >
                                                  <span className="breadcrumb-sep">
                                                    <i className="fa-solid fa-chevron-right" />
                                                  </span>
                                                  <button
                                                    type="button"
                                                    className={`breadcrumb-btn ${isLast ? "active" : ""}`}
                                                    onClick={() =>
                                                      setSelectedSubfolder(
                                                        targetPath,
                                                      )
                                                    }
                                                  >
                                                    {segment}
                                                  </button>
                                                </span>
                                              );
                                            })}
                                      </div>
                                      <button
                                        type="button"
                                        className="nested-folder-close"
                                        onClick={() => setShowFolderBar(false)}
                                        aria-label="Hide folders"
                                        title="Hide folders"
                                      >
                                        <i
                                          className="fa-solid fa-chevron-up"
                                          aria-hidden="true"
                                        />{" "}
                                        Hide
                                      </button>
                                    </div>
                                    {childFolders.length > 0 && (
                                      <div className="subfolder-chips">
                                        {childFolders.map((folder) => (
                                          <button
                                            key={folder.fullPath}
                                            type="button"
                                            className="subfolder-chip"
                                            onClick={() =>
                                              setSelectedSubfolder(
                                                folder.fullPath,
                                              )
                                            }
                                          >
                                            <i className="fa-solid fa-folder" />
                                            {folder.name}
                                            <span>{folder.count}</span>
                                          </button>
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                )}

                              {visibleTracks.length > 0 ? (
                                <div
                                  ref={setTrackListContainer}
                                  className="track-list-viewport"
                                  onScroll={(e) =>
                                    setListScrollTop(e.currentTarget.scrollTop)
                                  }
                                >
                                  <div
                                    className="track-list-spacer"
                                    style={{
                                      height: `${totalVirtualHeight}px`,
                                    }}
                                  >
                                    {virtualTracks.map((track, offset) => {
                                      const index = virtualStartIndex + offset;
                                      const isCurrent =
                                        current?.providerFileId ===
                                        track.providerFileId;
                                      const isDragging =
                                        draggedTrackId === track.providerFileId;
                                      const isDropTarget =
                                        dropTargetTrackId ===
                                        track.providerFileId;
                                      const popoverOpen =
                                        openPopoverTrackId ===
                                        track.providerFileId;
                                      const openDown =
                                        index * rowHeight - listScrollTop < 180;
                                      return (
                                        <div
                                          className={`track-row virtual-row ${isCurrent ? "is-current" : ""} ${isDragging ? "is-dragging" : ""} ${isDropTarget ? "is-drop-target" : ""} ${trackReorderMode ? "reorder-active" : ""} ${popoverOpen ? "is-menu-open" : ""}`}
                                          key={track.providerFileId}
                                          data-track-id={track.providerFileId}
                                          style={{
                                            height: `${rowHeight}px`,
                                            transform: `translateY(${index * rowHeight}px)`,
                                            zIndex: popoverOpen
                                              ? 25
                                              : undefined,
                                          }}
                                          draggable={trackReorderMode}
                                          role="button"
                                          tabIndex={0}
                                          onDragStart={
                                            trackReorderMode
                                              ? (e) => {
                                                  e.dataTransfer.effectAllowed =
                                                    "move";
                                                  e.dataTransfer.setData(
                                                    "text/plain",
                                                    track.providerFileId,
                                                  );
                                                  setDraggedTrackId(
                                                    track.providerFileId,
                                                  );
                                                }
                                              : undefined
                                          }
                                          onDragOver={
                                            trackReorderMode
                                              ? (event) => {
                                                  event.preventDefault();
                                                  event.dataTransfer.dropEffect =
                                                    "move";
                                                  if (
                                                    dropTargetTrackId !==
                                                    track.providerFileId
                                                  ) {
                                                    setDropTargetTrackId(
                                                      track.providerFileId,
                                                    );
                                                  }
                                                }
                                              : undefined
                                          }
                                          onDragLeave={
                                            trackReorderMode
                                              ? () => {
                                                  if (
                                                    dropTargetTrackId ===
                                                    track.providerFileId
                                                  ) {
                                                    setDropTargetTrackId(null);
                                                  }
                                                }
                                              : undefined
                                          }
                                          onDrop={
                                            trackReorderMode
                                              ? (e) => {
                                                  e.preventDefault();
                                                  e.stopPropagation();
                                                  const draggedId =
                                                    e.dataTransfer.getData(
                                                      "text/plain",
                                                    ) || draggedTrackId;
                                                  if (
                                                    draggedId &&
                                                    draggedId !==
                                                      track.providerFileId
                                                  ) {
                                                    reorderTrack(
                                                      draggedId,
                                                      track.providerFileId,
                                                    );
                                                  }
                                                  setDraggedTrackId(null);
                                                  setDropTargetTrackId(null);
                                                }
                                              : undefined
                                          }
                                          onDragEnd={
                                            trackReorderMode
                                              ? () => {
                                                  setDraggedTrackId(null);
                                                  setDropTargetTrackId(null);
                                                }
                                              : undefined
                                          }
                                          onClick={
                                            trackReorderMode
                                              ? undefined
                                              : () => playTrack(track)
                                          }
                                          onKeyDown={(event) => {
                                            if (
                                              !trackReorderMode &&
                                              (event.key === "Enter" ||
                                                event.key === " ")
                                            )
                                              playTrack(track);
                                          }}
                                        >
                                          {trackReorderMode && (
                                            <div
                                              className="track-reorder-controls"
                                              onClick={(e) =>
                                                e.stopPropagation()
                                              }
                                            >
                                              {/* <span
                                          className="track-grip"
                                          title="Hold & drag to reorder"
                                          onPointerDown={(e) => {
                                            if (e.button !== 0) return;
                                            e.stopPropagation();
                                            e.currentTarget.setPointerCapture(e.pointerId);
                                            setDraggedTrackId(track.providerFileId);
                                            pointerDragState.current = {
                                              pointerId: e.pointerId,
                                              trackId: track.providerFileId,
                                              targetId: null,
                                            };
                                          }}
                                          onPointerMove={(e) => {
                                            if (!pointerDragState.current || pointerDragState.current.pointerId !== e.pointerId) return;
                                            e.stopPropagation();
                                            const element = document.elementFromPoint(e.clientX, e.clientY);
                                            const row = element?.closest<HTMLElement>("[data-track-id]");
                                            const targetId = row?.dataset.trackId ?? null;
                                            if (targetId && targetId !== pointerDragState.current.trackId) {
                                              pointerDragState.current.targetId = targetId;
                                              setDropTargetTrackId(targetId);
                                            } else if (!targetId) {
                                              setDropTargetTrackId(null);
                                            }
                                          }}
                                          onPointerUp={(e) => {
                                            if (!pointerDragState.current || pointerDragState.current.pointerId !== e.pointerId) return;
                                            e.stopPropagation();
                                            try {
                                              e.currentTarget.releasePointerCapture(e.pointerId);
                                            } catch {}
                                            const { trackId, targetId } = pointerDragState.current;
                                            if (targetId && targetId !== trackId) {
                                              reorderTrack(trackId, targetId);
                                            }
                                            pointerDragState.current = null;
                                            setDraggedTrackId(null);
                                            setDropTargetTrackId(null);
                                          }}
                                          onPointerCancel={() => {
                                            pointerDragState.current = null;
                                            setDraggedTrackId(null);
                                            setDropTargetTrackId(null);
                                          }}
                                        >
                                          <i className="fa-solid fa-grip-vertical" />
                                        </span> */}
                                              <div className="track-move-buttons">
                                                <button
                                                  type="button"
                                                  className="track-move-btn"
                                                  disabled={index === 0}
                                                  onClick={(e) => {
                                                    e.stopPropagation();
                                                    moveTrackInList(
                                                      track.providerFileId,
                                                      "up",
                                                    );
                                                  }}
                                                  title="Move up"
                                                  aria-label="Move track up"
                                                >
                                                  <i className="fa-solid fa-chevron-up" />
                                                </button>
                                                <button
                                                  type="button"
                                                  className="track-move-btn"
                                                  disabled={
                                                    index ===
                                                    visibleTracks.length - 1
                                                  }
                                                  onClick={(e) => {
                                                    e.stopPropagation();
                                                    moveTrackInList(
                                                      track.providerFileId,
                                                      "down",
                                                    );
                                                  }}
                                                  title="Move down"
                                                  aria-label="Move track down"
                                                >
                                                  <i className="fa-solid fa-chevron-down" />
                                                </button>
                                              </div>
                                            </div>
                                          )}
                                          <span className="track-number">
                                            {isCurrent && isPlaying ? (
                                              <span className="equalizer">
                                                <i />
                                                <i />
                                                <i />
                                              </span>
                                            ) : (
                                              String(index + 1).padStart(
                                                2,
                                                "00",
                                              )
                                            )}
                                          </span>
                                          <span
                                            className={`track-art art-${index % 5}`}
                                          >
                                            <i
                                              className={
                                                isCurrent && isPlaying
                                                  ? "fa-solid fa-pause"
                                                  : "fa-solid fa-music"
                                              }
                                            />
                                          </span>
                                          {(() => {
                                            const { title, ext } =
                                              splitSongNameAndExt(track.name);
                                            const showSubtitle =
                                              selectedView !== "all" ||
                                              Boolean(debouncedQuery.trim());
                                            const folderSegments = (
                                              track.folderPath ?? ""
                                            )
                                              .split("/")
                                              .filter(Boolean);
                                            const leafFolder =
                                              folderSegments[
                                                folderSegments.length - 1
                                              ] ?? "";
                                            const subtitleText =
                                              leafFolder ||
                                              (isLocalMode
                                                ? "Local library"
                                                : "Cloud library");
                                            return (
                                              <>
                                                <span
                                                  className="track-info"
                                                  title={
                                                    track.folderPath
                                                      ? `${title}\n${track.folderPath}`
                                                      : title
                                                  }
                                                >
                                                  <strong>{title}</strong>
                                                  {showSubtitle && (
                                                    <small>
                                                      {subtitleText}
                                                    </small>
                                                  )}
                                                </span>
                                                {ext && (
                                                  <span className="track-ext-badge">
                                                    {ext}
                                                  </span>
                                                )}
                                              </>
                                            );
                                          })()}

                                          {/* Per-track action area */}
                                          <div
                                            className="track-menu-wrap"
                                            onClick={(e) => e.stopPropagation()}
                                          >
                                            {selectedView === "liked" ? (
                                              <button
                                                className="track-action remove-track"
                                                onClick={() =>
                                                  removeFromCurrentList(track)
                                                }
                                                aria-label={`Unlike ${track.name}`}
                                              >
                                                <i className="fa-solid fa-trash-can" />
                                              </button>
                                            ) : selectedPlaylist ? (
                                              <button
                                                className="track-action remove-track"
                                                onClick={() =>
                                                  removeFromCurrentList(track)
                                                }
                                                aria-label={`Remove ${track.name} from playlist`}
                                              >
                                                <i className="fa-solid fa-trash-can" />
                                              </button>
                                            ) : (
                                              <button
                                                className={`track-menu-btn${popoverOpen ? " open" : ""}`}
                                                aria-label="Playlist options"
                                                aria-haspopup="true"
                                                aria-expanded={popoverOpen}
                                                onClick={() =>
                                                  setOpenPopoverTrackId(
                                                    popoverOpen
                                                      ? null
                                                      : track.providerFileId,
                                                  )
                                                }
                                              >
                                                <i className="fa-solid fa-ellipsis-vertical" />
                                              </button>
                                            )}

                                            {/* Playlist assignment popover */}
                                            {popoverOpen && (
                                              <>
                                                {/* Backdrop to close on outside click */}
                                                <div
                                                  style={{
                                                    position: "fixed",
                                                    inset: 0,
                                                    zIndex: 19,
                                                  }}
                                                  onClick={() =>
                                                    setOpenPopoverTrackId(null)
                                                  }
                                                />
                                                <div
                                                  className={`track-popover${openDown ? " open-down" : ""}`}
                                                  role="menu"
                                                >
                                                  <div className="track-popover-label">
                                                    Add to playlist
                                                  </div>
                                                  {playlists.length === 0 && (
                                                    <div
                                                      className="track-popover-item"
                                                      style={{
                                                        color: "#666b60",
                                                        cursor: "default",
                                                        fontSize: 12,
                                                      }}
                                                    >
                                                      No playlists yet
                                                    </div>
                                                  )}
                                                  {playlists.map((pl) => {
                                                    const already =
                                                      pl.trackIds.includes(
                                                        track.providerFileId,
                                                      );
                                                    return (
                                                      <button
                                                        key={pl.id}
                                                        className={`track-popover-item${already ? " in-playlist" : ""}`}
                                                        role="menuitem"
                                                        onClick={() =>
                                                          already
                                                            ? removeTrackFromPlaylist(
                                                                track,
                                                                pl.id,
                                                              )
                                                            : addTrackToPlaylist(
                                                                track,
                                                                pl.id,
                                                              )
                                                        }
                                                      >
                                                        <i
                                                          className={
                                                            already
                                                              ? "fa-solid fa-circle-check"
                                                              : "fa-regular fa-circle"
                                                          }
                                                        />
                                                        {pl.name}
                                                      </button>
                                                    );
                                                  })}
                                                  <div className="track-popover-divider" />
                                                  <button
                                                    className="track-popover-item new-pl"
                                                    role="menuitem"
                                                    onClick={() =>
                                                      openPlaylistModal(track)
                                                    }
                                                  >
                                                    <i className="fa-solid fa-plus" />{" "}
                                                    New playlist
                                                  </button>
                                                </div>
                                              </>
                                            )}
                                          </div>
                                        </div>
                                      );
                                    })}
                                  </div>
                                </div>
                              ) : (
                                <div className="empty-state">
                                  <span>⌕</span>
                                  <h3>No songs found</h3>
                                  <p>Try a different search.</p>
                                </div>
                              )}
                            </section>
                          </>
                        }
                      />
                      <Route
                        path="/"
                        element={<Navigate to="/player" replace />}
                      />
                      <Route
                        path="*"
                        element={<Navigate to="/player" replace />}
                      />
                    </Routes>
                  </main>

                  {showNowPlayingRail && (
                    <aside
                      className="now-playing-rail"
                      aria-label="Now Playing details"
                    >
                      <div className="rail-header">
                        <span className="rail-heading">{viewTitle}</span>
                        <div className="rail-header-actions">
                          {current && (
                            <button
                              type="button"
                              className="rail-icon-btn"
                              onClick={() => setIsPlayerMaximized(true)}
                              title="Open fullscreen player (F)"
                              aria-label="Open fullscreen player"
                            >
                              <i className="fa-solid fa-up-right-and-down-left-from-center" />
                            </button>
                          )}
                          <button
                            type="button"
                            className="rail-icon-btn"
                            onClick={() => setShowNowPlayingRail(false)}
                            title="Hide Now Playing panel"
                            aria-label="Hide Now Playing panel"
                          >
                            <i className="fa-solid fa-xmark" />
                          </button>
                        </div>
                      </div>

                      <div className="rail-scroll">
                        <div
                          className="rail-art-card"
                          onClick={() => current && setIsPlayerMaximized(true)}
                          style={{ cursor: current ? "pointer" : "default" }}
                          title={
                            current
                              ? "Click to open fullscreen player"
                              : undefined
                          }
                        >
                          {currentArtSrc ? (
                            <img
                              src={currentArtSrc}
                              alt={
                                currentMetadata?.title ||
                                trackTitleWithoutExt(current?.name) ||
                                "Album art"
                              }
                            />
                          ) : (
                            <div className="rail-art-placeholder">
                              <i
                                className={
                                  current
                                    ? "fa-solid fa-music"
                                    : "fa-solid fa-compact-disc"
                                }
                              />
                            </div>
                          )}
                        </div>

                        <div className="rail-track-meta">
                          <div className="rail-title-row">
                            <div className="rail-title-block">
                              <h3>
                                {currentMetadata?.title ||
                                  trackTitleWithoutExt(current?.name) ||
                                  "Nothing playing yet"}
                              </h3>
                              <p>
                                {currentMetadata?.artist ||
                                  (current
                                    ? current.folderPath ||
                                      (isLocalMode
                                        ? "Local library"
                                        : "Cloud library")
                                    : "Select any song from your library")}
                              </p>
                              {(() => {
                                const q = getAudioQualityBadge(
                                  currentMetadata,
                                  current,
                                );
                                if (!q) return null;
                                return (
                                  <span
                                    className={`audio-quality-badge ${q.tier}`}
                                    title="Audio stream quality"
                                  >
                                    <i
                                      className={
                                        q.tier === "standard"
                                          ? "fa-solid fa-wave-square"
                                          : "fa-solid fa-gem"
                                      }
                                    />{" "}
                                    {q.label}
                                    {q.detail ? ` · ${q.detail}` : ""}
                                  </span>
                                );
                              })()}
                            </div>
                            {current && (
                              <button
                                type="button"
                                className={`heart-button ${currentIsLiked ? "liked" : ""}`}
                                onClick={() => toggleLike()}
                                aria-label={
                                  currentIsLiked ? "Unlike song" : "Like song"
                                }
                                title={
                                  currentIsLiked ? "Unlike song" : "Like song"
                                }
                              >
                                <i className="fa-solid fa-heart" />
                              </button>
                            )}
                          </div>

                          {current &&
                            (() => {
                              const railAlbum = cleanMetaText(
                                currentMetadata?.album,
                              );
                              const railYear = cleanMetaYear(
                                currentMetadata?.year,
                              );
                              const railGenres = (currentMetadata?.genre ?? [])
                                .map((g) => cleanMetaText(g))
                                .filter((g): g is string => Boolean(g))
                                .slice(0, 2);
                              const railSize = formatFileSize(current.size);
                              const railFolder = cleanMetaText(
                                current.folderPath,
                              );
                              const railExt = splitSongNameAndExt(
                                current.name,
                              ).ext;
                              if (
                                !railAlbum &&
                                railYear === undefined &&
                                railGenres.length === 0 &&
                                !railSize &&
                                !railFolder &&
                                !railExt
                              ) {
                                return null;
                              }
                              return (
                                <div className="rail-meta-chips">
                                  {Boolean(railExt) && (
                                    <span className="rail-chip rail-chip-ext">
                                      {railExt}
                                    </span>
                                  )}
                                  {Boolean(railAlbum) && (
                                    <span className="rail-chip">
                                      <i className="fa-solid fa-record-vinyl" />{" "}
                                      {railAlbum}
                                    </span>
                                  )}
                                  {railYear !== undefined && (
                                    <span className="rail-chip">
                                      {railYear}
                                    </span>
                                  )}
                                  {railGenres.map((g) => (
                                    <span className="rail-chip" key={g}>
                                      {g}
                                    </span>
                                  ))}
                                  {Boolean(railSize) && (
                                    <span className="rail-chip">
                                      {railSize}
                                    </span>
                                  )}
                                  {Boolean(railFolder) && (
                                    <span className="rail-chip">
                                      <i className="fa-solid fa-folder-open" />{" "}
                                      {railFolder}
                                    </span>
                                  )}
                                </div>
                              );
                            })()}
                        </div>

                        <div className="rail-queue-card">
                          <div className="rail-queue-header">
                            <strong>Up next</strong>
                            {current && (
                              <button
                                type="button"
                                className="rail-open-fs-link"
                                onClick={() => setIsPlayerMaximized(true)}
                              >
                                Full view
                              </button>
                            )}
                          </div>
                          <div className="rail-queue-list">
                            {(() => {
                              const queue =
                                visibleTracks.length > 0
                                  ? visibleTracks
                                  : tracks;
                              if (!queue.length) {
                                return (
                                  <p className="rail-empty">
                                    No songs in queue
                                  </p>
                                );
                              }
                              const currentIdx = current
                                ? queue.findIndex(
                                    (t) =>
                                      t.providerFileId ===
                                      current.providerFileId,
                                  )
                                : -1;
                              const upcoming =
                                currentIdx >= 0
                                  ? [
                                      ...queue.slice(
                                        currentIdx + 1,
                                        currentIdx + 12,
                                      ),
                                      ...queue.slice(
                                        0,
                                        Math.max(
                                          0,
                                          11 -
                                            (queue.length - (currentIdx + 1)),
                                        ),
                                      ),
                                    ].filter(
                                      (t) =>
                                        t.providerFileId !==
                                        current?.providerFileId,
                                    )
                                  : queue.slice(0, 10);
                              if (!upcoming.length) {
                                return (
                                  <p className="rail-empty">
                                    Playing the only track in this list
                                  </p>
                                );
                              }
                              return upcoming.map((item) => {
                                const { title, ext } = splitSongNameAndExt(
                                  item.name,
                                );
                                return (
                                  <button
                                    type="button"
                                    key={item.providerFileId}
                                    className="rail-queue-row"
                                    onClick={() => void playTrack(item)}
                                  >
                                    <span className="rail-queue-icon">
                                      <i className="fa-solid fa-music" />
                                    </span>
                                    <span className="rail-queue-info">
                                      <strong>{title}</strong>
                                      <small>
                                        {item.folderPath ||
                                          (isLocalMode
                                            ? "Local library"
                                            : "Cloud library")}
                                      </small>
                                    </span>
                                    {ext && (
                                      <span className="track-ext-badge rail-ext-badge">
                                        {ext}
                                      </span>
                                    )}
                                  </button>
                                );
                              });
                            })()}
                          </div>
                        </div>
                      </div>
                    </aside>
                  )}
                </div>

                <>
                  {/* Collapsed Mini-Player Pill */}
                  {isPlayerMinimized ? (
                    <div
                      className="mini-player-pill"
                      onClick={() => setIsPlayerMinimized(false)}
                      onTouchStart={(e) => {
                        e.stopPropagation();
                        captureTouchStart(e);
                      }}
                      onTouchEnd={(e) => {
                        e.stopPropagation();
                        const delta = readTouchDelta(e);
                        if (!delta) return;
                        if (
                          Math.abs(delta.dx) > 45 &&
                          Math.abs(delta.dx) > Math.abs(delta.dy) * 1.3
                        ) {
                          if (delta.dx < 0) playNext();
                          else playPrev();
                        } else if (
                          delta.dy < -36 &&
                          Math.abs(delta.dy) > Math.abs(delta.dx) * 1.3
                        ) {
                          setIsPlayerMinimized(false);
                        }
                      }}
                      title="Click or swipe to control"
                    >
                      <div className="mini-art-wrap">
                        {currentArtSrc ? (
                          <img
                            className="mini-art"
                            src={currentArtSrc}
                            alt="Art"
                          />
                        ) : (
                          <span className="mini-art-placeholder">
                            <i className="fa-solid fa-music" />
                          </span>
                        )}
                      </div>
                      <div className="mini-info">
                        <strong>
                          {currentMetadata?.title ||
                            trackTitleWithoutExt(current?.name) ||
                            "No song playing"}
                        </strong>
                        <small>
                          {currentMetadata?.artist ||
                            current?.folderPath ||
                            (isLocalMode ? "Local library" : "Cloud library")}
                        </small>
                      </div>
                      <div
                        className="mini-controls"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          className="mini-play-btn"
                          onClick={togglePlayback}
                          aria-label={isPlaying ? "Pause" : "Play"}
                          title={isPlaying ? "Pause" : "Play"}
                        >
                          <i
                            className={
                              isPlaying
                                ? "fa-solid fa-pause"
                                : "fa-solid fa-play"
                            }
                          />
                        </button>
                        <button
                          onClick={playNext}
                          aria-label="Next song"
                          title="Next song"
                        >
                          <i className="fa-solid fa-forward-step" />
                        </button>
                        <button
                          className="mini-expand-btn"
                          onClick={() => setIsPlayerMinimized(false)}
                          title="Expand full player bar"
                          aria-label="Expand player"
                        >
                          <i className="fa-solid fa-chevron-up" />
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div
                      className="player-bar"
                      onTouchStart={(e) => {
                        e.stopPropagation();
                        captureTouchStart(e);
                      }}
                      onTouchEnd={(e) => {
                        e.stopPropagation();
                        const delta = readTouchDelta(e);
                        if (!delta || delta.isRange) return;
                        if (
                          Math.abs(delta.dx) > 55 &&
                          Math.abs(delta.dx) > Math.abs(delta.dy) * 1.4
                        ) {
                          if (delta.dx < 0) playNext();
                          else playPrev();
                        } else if (
                          Math.abs(delta.dy) > 45 &&
                          Math.abs(delta.dy) > Math.abs(delta.dx) * 1.4
                        ) {
                          if (delta.dy < 0 && current)
                            setIsPlayerMaximized(true);
                          else if (delta.dy > 0) setIsPlayerMinimized(true);
                        }
                      }}
                    >
                      <div
                        className="now-playing"
                        onClick={() => current && setIsPlayerMaximized(true)}
                        title={
                          current ? "Click to open full player" : undefined
                        }
                        style={{ cursor: current ? "pointer" : "default" }}
                      >
                        {currentArtSrc ? (
                          <img
                            className="now-art"
                            src={currentArtSrc}
                            alt="Album art"
                            style={{ objectFit: "cover", borderRadius: "4px" }}
                          />
                        ) : (
                          <span className="now-art">
                            <i
                              className={
                                current
                                  ? "fa-solid fa-music"
                                  : "fa-solid fa-minus"
                              }
                            />
                          </span>
                        )}
                        <div>
                          <strong>
                            {currentMetadata?.title ||
                              trackTitleWithoutExt(current?.name) ||
                              "Choose a song to start listening"}
                          </strong>
                          <small>
                            {decodingStatus ? (
                              <span className="decoder-status-pill">
                                <i className="fa-solid fa-spinner fa-spin" />{" "}
                                {decodingStatus}
                              </span>
                            ) : currentMetadata?.artist ||
                              currentMetadata?.album ? (
                              [
                                currentMetadata.artist,
                                currentMetadata.album,
                                currentMetadata.year,
                                currentMetadata.genre?.join(", "),
                              ]
                                .filter(Boolean)
                                .join(" • ")
                            ) : current ? (
                              current.folderPath ||
                              (isLocalMode ? "Local library" : "Cloud library")
                            ) : (
                              "Your next favorite is waiting"
                            )}
                          </small>
                        </div>
                        <button
                          className={`heart-button ${currentIsLiked ? "liked" : ""}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleLike();
                          }}
                          aria-label={
                            currentIsLiked ? "Unlike song" : "Like song"
                          }
                          title={currentIsLiked ? "Unlike song" : "Like song"}
                        >
                          <i className="fa-solid fa-heart" />
                        </button>
                        <button
                          className="player-size-btn player-min-mobile-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            setIsPlayerMinimized(true);
                          }}
                          aria-label="Minimize player bar"
                          title="Minimize player bar"
                        >
                          <i className="fa-solid fa-chevron-down" />
                        </button>
                      </div>
                      <div className="player-controls">
                        <div className="control-buttons">
                          <button
                            className={`spotify-ctrl-btn ${shuffle ? "control-active" : ""}`}
                            onClick={() => setShuffle((value) => !value)}
                            aria-label={
                              shuffle ? "Disable shuffle" : "Enable shuffle"
                            }
                            title="Shuffle"
                          >
                            <i className="fa-solid fa-shuffle" />
                          </button>
                          <button
                            className="spotify-ctrl-btn"
                            onClick={playPrev}
                            aria-label="Previous song"
                            title="Previous (P)"
                          >
                            <i className="fa-solid fa-backward-step" />
                          </button>
                          <button
                            className="spotify-ctrl-btn desktop-ctrl-btn"
                            onClick={() => skipBy(-10)}
                            aria-label="Rewind 10 seconds"
                            title="Back 10s (←)"
                          >
                            <i className="fa-solid fa-rotate-left" />
                          </button>
                          <button
                            className="play-button spotify-play-btn"
                            onClick={togglePlayback}
                            aria-label={isPlaying ? "Pause" : "Play"}
                            title={isPlaying ? "Pause (Space)" : "Play (Space)"}
                          >
                            <i
                              className={
                                isPlaying
                                  ? "fa-solid fa-pause"
                                  : "fa-solid fa-play"
                              }
                            />
                          </button>
                          <button
                            className="spotify-ctrl-btn desktop-ctrl-btn"
                            onClick={() => skipBy(10)}
                            aria-label="Forward 10 seconds"
                            title="Forward 10s (→)"
                          >
                            <i className="fa-solid fa-rotate-right" />
                          </button>
                          <button
                            className="spotify-ctrl-btn"
                            onClick={playNext}
                            aria-label="Next song"
                            title="Next (N)"
                          >
                            <i className="fa-solid fa-forward-step" />
                          </button>
                          <button
                            className={`spotify-ctrl-btn repeat-control ${
                              repeatMode !== "none" ? "control-active" : ""
                            }`}
                            onClick={cycleRepeat}
                            aria-label={`Repeat ${repeatMode}`}
                            title={`Repeat ${repeatMode}`}
                          >
                            <i className="fa-solid fa-repeat" />
                            {repeatMode === "one" && <small>1</small>}
                          </button>
                        </div>
                        <div className="progress-row">
                          <span>{formatTime(currentTime)}</span>
                          <input
                            type="range"
                            min="0"
                            max={duration || 0}
                            step="0.1"
                            value={Math.min(currentTime, duration || 0)}
                            onChange={handleSeek}
                            aria-label="Song progress"
                          />
                          <span>{formatTime(duration)}</span>
                        </div>
                      </div>
                      <div className="volume-control">
                        <button
                          className={`volume-mute-btn ${isMuted ? "muted" : ""}`}
                          onClick={toggleMute}
                          aria-label={isMuted ? "Unmute" : "Mute"}
                          title={isMuted ? "Unmute" : "Mute"}
                        >
                          <i
                            className={
                              isMuted || volume === 0
                                ? "fa-solid fa-volume-xmark"
                                : volume < 0.4
                                  ? "fa-solid fa-volume-low"
                                  : "fa-solid fa-volume-high"
                            }
                          />
                        </button>
                        <input
                          type="range"
                          min="0"
                          max="1"
                          step="0.01"
                          value={isMuted ? 0 : volume}
                          onChange={handleVolume}
                          aria-label="Volume"
                        />
                        <span className="volume-percent">
                          {Math.round((isMuted ? 0 : volume) * 100)}%
                        </span>
                        <button
                          className={`player-size-btn desktop-rail-toggle ${showNowPlayingRail ? "control-active" : ""}`}
                          onClick={() => setShowNowPlayingRail((prev) => !prev)}
                          aria-label="Toggle Now Playing sidebar"
                          title="Toggle Now Playing sidebar"
                        >
                          <i className="fa-solid fa-table-columns" />
                        </button>
                        <button
                          className="player-size-btn desktop-ctrl-btn"
                          disabled={!current}
                          onClick={() => current && setIsPlayerMaximized(true)}
                          aria-label="Open full player"
                          title="Open full player (F)"
                        >
                          <i className="fa-solid fa-up-right-and-down-left-from-center" />
                        </button>
                        <button
                          className="player-size-btn"
                          onClick={() => setIsPlayerMinimized(true)}
                          aria-label="Minimize player bar"
                          title="Minimize player bar"
                        >
                          <i className="fa-solid fa-chevron-down" />
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Fullscreen Maximize Mode (Big Desktop Command Center + Clean Mobile View) */}
                  {isPlayerMaximized && (
                    <div
                      className="fullscreen-player-overlay"
                      role="dialog"
                      aria-modal="true"
                      onTouchStart={(e) => {
                        e.stopPropagation();
                        captureTouchStart(e);
                      }}
                      onTouchEnd={(e) => {
                        e.stopPropagation();
                        const delta = readTouchDelta(e);
                        if (!delta || delta.isRange) return;
                        if (
                          delta.dy < -55 &&
                          Math.abs(delta.dy) > Math.abs(delta.dx) * 1.3
                        ) {
                          setShowMobileQueue(true);
                        } else if (
                          delta.dy > 75 &&
                          Math.abs(delta.dy) > Math.abs(delta.dx) * 1.4
                        ) {
                          if (showMobileQueue) setShowMobileQueue(false);
                          else setIsPlayerMaximized(false);
                        } else if (
                          !showMobileQueue &&
                          Math.abs(delta.dx) > 65 &&
                          Math.abs(delta.dx) > Math.abs(delta.dy) * 1.4
                        ) {
                          if (delta.dx < 0) playNext();
                          else playPrev();
                        }
                      }}
                    >
                      <div className="fs-ambient-bg" />
                      <div className="fs-container">
                        <header className="fs-top-bar">
                          <button
                            className="fs-icon-btn"
                            onClick={() => setIsPlayerMaximized(false)}
                            title="Minimize (Esc)"
                            aria-label="Minimize"
                          >
                            <i className="fa-solid fa-chevron-down" />
                          </button>
                          <div className="fs-top-title">
                            <span className="fs-sub-label">PLAYING FROM</span>
                            <strong>{viewTitle}</strong>
                          </div>
                          <button
                            className={`fs-icon-btn ${currentIsLiked ? "liked" : ""}`}
                            onClick={() => toggleLike()}
                            title={currentIsLiked ? "Unlike song" : "Like song"}
                            aria-label={
                              currentIsLiked ? "Unlike song" : "Like song"
                            }
                          >
                            <i className="fa-solid fa-heart" />
                          </button>
                        </header>

                        <main className="fs-main-content">
                          <div className="fs-left-column">
                            <div className="fs-stage-left">
                              <div
                                className="fs-art-container"
                                onClick={() => {
                                  const now = Date.now();
                                  if (now - lastArtTapRef.current < 300) {
                                    togglePlayback();
                                    lastArtTapRef.current = 0;
                                  } else {
                                    lastArtTapRef.current = now;
                                  }
                                }}
                                title="Double-tap to play/pause, swipe left/right to change track"
                              >
                                {currentArtSrc ? (
                                  <img
                                    className="fs-artwork"
                                    src={currentArtSrc}
                                    alt={
                                      currentMetadata?.title ||
                                      trackTitleWithoutExt(current?.name) ||
                                      "Album art"
                                    }
                                  />
                                ) : (
                                  <div className="fs-artwork-placeholder">
                                    <i className="fa-solid fa-music" />
                                  </div>
                                )}
                              </div>

                              <div className="fs-track-header">
                                <div className="fs-track-meta">
                                  <h2 className="fs-title">
                                    {currentMetadata?.title ||
                                      trackTitleWithoutExt(current?.name) ||
                                      "No song selected"}
                                  </h2>
                                  <p
                                    ref={fsArtistWrapRef}
                                    className={`fs-artist${fsArtistMarquee.active ? " is-marquee" : ""}`}
                                    style={
                                      fsArtistMarquee.active
                                        ? ({
                                            "--marquee-distance": `-${fsArtistMarquee.distance}px`,
                                            "--marquee-duration": `${fsArtistMarquee.duration}s`,
                                          } as React.CSSProperties)
                                        : undefined
                                    }
                                  >
                                    <span
                                      ref={fsArtistTextRef}
                                      className="fs-artist-text"
                                    >
                                      {currentMetadata?.artist ||
                                      currentMetadata?.album
                                        ? [
                                            currentMetadata.artist,
                                            currentMetadata.album,
                                            currentMetadata.year,
                                          ]
                                            .filter(Boolean)
                                            .join(" • ")
                                        : current?.folderPath ||
                                          (isLocalMode
                                            ? "Local library"
                                            : "Cloud library")}
                                    </span>
                                  </p>
                                  {(() => {
                                    const q = getAudioQualityBadge(
                                      currentMetadata,
                                      current,
                                    );
                                    if (!current?.folderPath && !q) return null;
                                    return (
                                      <div className="fs-meta-pills">
                                        {current?.folderPath && (
                                          <span
                                            className="fs-folder-pill fs-desktop-only"
                                            title={current.folderPath}
                                          >
                                            <i
                                              className="fa-solid fa-folder-open"
                                              aria-hidden="true"
                                            />
                                            <span className="fs-folder-pill-text">
                                              {current.folderPath}
                                            </span>
                                          </span>
                                        )}
                                        {q && (
                                          <span
                                            className={`audio-quality-badge ${q.tier}`}
                                          >
                                            <i
                                              className={
                                                q.tier === "standard"
                                                  ? "fa-solid fa-wave-square"
                                                  : "fa-solid fa-gem"
                                              }
                                            />{" "}
                                            {q.label}
                                            {q.detail ? ` · ${q.detail}` : ""}
                                          </span>
                                        )}
                                      </div>
                                    );
                                  })()}
                                </div>
                              </div>
                            </div>

                            <div className="fs-controller-group">
                              <div className="fs-progress-section">
                                <input
                                  type="range"
                                  className="fs-seek-slider"
                                  min="0"
                                  max={duration || 0}
                                  step="0.1"
                                  value={Math.min(currentTime, duration || 0)}
                                  onChange={handleSeek}
                                  aria-label="Seek track"
                                />
                                <div className="fs-time-labels">
                                  <span>{formatTime(currentTime)}</span>
                                  <span>
                                    -
                                    {formatTime(
                                      Math.max(
                                        0,
                                        (duration || 0) - currentTime,
                                      ),
                                    )}
                                  </span>
                                  <span>{formatTime(duration)}</span>
                                </div>
                              </div>

                              <div className="fs-controls-section">
                                <button
                                  className={`fs-btn-secondary ${shuffle ? "control-active" : ""}`}
                                  onClick={() => setShuffle((value) => !value)}
                                  title="Shuffle"
                                  aria-label="Shuffle"
                                >
                                  <i className="fa-solid fa-shuffle" />
                                </button>
                                <button
                                  className="fs-btn-step"
                                  onClick={playPrev}
                                  title="Previous track (P)"
                                  aria-label="Previous track"
                                >
                                  <i className="fa-solid fa-backward-step" />
                                </button>
                                <button
                                  className="fs-btn-secondary"
                                  onClick={() => skipBy(-10)}
                                  title="Back 10s (←)"
                                  aria-label="Rewind 10 seconds"
                                >
                                  <i className="fa-solid fa-rotate-left" />
                                </button>
                                <button
                                  className="fs-play-btn"
                                  onClick={togglePlayback}
                                  title={
                                    isPlaying ? "Pause (Space)" : "Play (Space)"
                                  }
                                  aria-label={isPlaying ? "Pause" : "Play"}
                                >
                                  <i
                                    className={
                                      isPlaying
                                        ? "fa-solid fa-pause"
                                        : "fa-solid fa-play"
                                    }
                                  />
                                </button>
                                <button
                                  className="fs-btn-secondary"
                                  onClick={() => skipBy(10)}
                                  title="Forward 10s (→)"
                                  aria-label="Forward 10 seconds"
                                >
                                  <i className="fa-solid fa-rotate-right" />
                                </button>
                                <button
                                  className="fs-btn-step"
                                  onClick={playNext}
                                  title="Next track (N)"
                                  aria-label="Next track"
                                >
                                  <i className="fa-solid fa-forward-step" />
                                </button>
                                <button
                                  className={`fs-btn-secondary ${repeatMode !== "none" ? "control-active" : ""}`}
                                  onClick={cycleRepeat}
                                  title={`Repeat ${repeatMode}`}
                                  aria-label={`Repeat ${repeatMode}`}
                                >
                                  <i className="fa-solid fa-repeat" />
                                  {repeatMode === "one" && (
                                    <small className="fs-repeat-badge">1</small>
                                  )}
                                </button>
                              </div>

                              <div className="fs-footer-row">
                                <div className="fs-volume-wrap">
                                  <button
                                    className={`fs-vol-btn ${isMuted ? "muted" : ""}`}
                                    onClick={toggleMute}
                                    title={isMuted ? "Unmute (M)" : "Mute (M)"}
                                  >
                                    <i
                                      className={
                                        isMuted || volume === 0
                                          ? "fa-solid fa-volume-xmark"
                                          : volume < 0.4
                                            ? "fa-solid fa-volume-low"
                                            : "fa-solid fa-volume-high"
                                      }
                                    />
                                  </button>
                                  <input
                                    type="range"
                                    className="fs-volume-slider"
                                    min="0"
                                    max="1"
                                    step="0.01"
                                    value={isMuted ? 0 : volume}
                                    onChange={handleVolume}
                                    aria-label="Volume"
                                  />
                                  <span className="fs-vol-percent">
                                    {Math.round((isMuted ? 0 : volume) * 100)}%
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  className="fs-speed-btn"
                                  onClick={cyclePlaybackRate}
                                  title="Playback speed"
                                >
                                  {playbackRate}x
                                </button>
                                {/* <span className="fs-device-badge fs-desktop-only">
                                <i
                                  className={
                                    isLocalMode
                                      ? "fa-solid fa-hard-drive"
                                      : "fa-solid fa-cloud"
                                  }
                                />{" "}
                                {isLocalMode
                                  ? "Offline Local"
                                  : "Ownify Player"}
                              </span> */}
                              </div>

                              <div
                                className="fs-swipe-up-cue fs-mobile-only"
                                onClick={() => setShowMobileQueue(true)}
                                aria-label="Swipe up for queue"
                              >
                                <span
                                  className="fs-swipe-chevrons"
                                  aria-hidden="true"
                                >
                                  <i className="fa-solid fa-chevron-up" />
                                  <i className="fa-solid fa-chevron-up" />
                                </span>
                                <span>Swipe up for queue</span>
                              </div>
                            </div>
                          </div>

                          <div
                            className={`fs-queue-panel ${showMobileQueue ? "mobile-queue-open" : "fs-desktop-only"}`}
                            onTouchStart={(e) => {
                              e.stopPropagation();
                              captureTouchStart(e);
                            }}
                            onTouchEnd={(e) => {
                              e.stopPropagation();
                              const delta = readTouchDelta(e);
                              if (
                                delta &&
                                delta.dy > 70 &&
                                Math.abs(delta.dy) > Math.abs(delta.dx) * 1.3
                              ) {
                                setShowMobileQueue(false);
                              }
                            }}
                          >
                            <div className="fs-queue-drag-handle fs-mobile-only" />
                            <div className="fs-queue-header">
                              <span>
                                <i className="fa-solid fa-list-ul" /> Queue ·{" "}
                                {viewTitle}
                              </span>
                              <div className="fs-queue-header-right">
                                <small>
                                  {
                                    (visibleTracks.length > 0
                                      ? visibleTracks
                                      : tracks
                                    ).length
                                  }{" "}
                                  songs
                                </small>
                                <button
                                  type="button"
                                  className="fs-queue-close-btn fs-mobile-only"
                                  onClick={() => setShowMobileQueue(false)}
                                  aria-label="Close queue"
                                  title="Close queue"
                                >
                                  <i className="fa-solid fa-xmark" />
                                </button>
                              </div>
                            </div>
                            <div
                              className="fs-queue-list"
                              onTouchStart={(e) => e.stopPropagation()}
                              onTouchEnd={(e) => e.stopPropagation()}
                            >
                              {(() => {
                                const queueSource =
                                  visibleTracks.length > 0
                                    ? visibleTracks
                                    : tracks;
                                const activeIdx = current
                                  ? queueSource.findIndex(
                                      (t) =>
                                        t.providerFileId ===
                                        current.providerFileId,
                                    )
                                  : 0;
                                const sliceStart =
                                  queueSource.length > 200 && activeIdx > 30
                                    ? activeIdx - 20
                                    : 0;
                                return queueSource
                                  .slice(sliceStart, sliceStart + 200)
                                  .map((item, offset) => {
                                    const qIdx = sliceStart + offset;
                                    const active =
                                      current?.providerFileId ===
                                      item.providerFileId;
                                    const { title, ext } = splitSongNameAndExt(
                                      item.name,
                                    );
                                    return (
                                      <button
                                        type="button"
                                        key={item.providerFileId}
                                        className={`fs-queue-item${active ? " active" : ""}`}
                                        onClick={() => {
                                          void playTrack(item);
                                          setShowMobileQueue(false);
                                        }}
                                      >
                                        <span className="fs-queue-idx">
                                          {active && isPlaying ? (
                                            <span className="equalizer">
                                              <i />
                                              <i />
                                              <i />
                                            </span>
                                          ) : (
                                            String(qIdx + 1).padStart(2, "0")
                                          )}
                                        </span>
                                        <span className="fs-queue-name">
                                          <strong>{title}</strong>
                                          {item.folderPath && (
                                            <small>{item.folderPath}</small>
                                          )}
                                        </span>
                                        {ext && (
                                          <span className="track-ext-badge fs-ext-badge">
                                            {ext}
                                          </span>
                                        )}
                                        {active && (
                                          <span className="fs-queue-playing">
                                            Playing
                                          </span>
                                        )}
                                      </button>
                                    );
                                  });
                              })()}
                            </div>
                            <div className="fs-shortcuts-hint fs-desktop-only">
                              <span>Space: Play/Pause</span>
                              <span>←/→: ±10s</span>
                              <span>↑/↓: Vol</span>
                              <span>N/P: Next/Prev</span>
                              <span>M: Mute</span>
                              <span>Esc: Close</span>
                            </div>
                          </div>
                        </main>
                      </div>
                    </div>
                  )}
                </>
                <audio
                  crossOrigin={
                    (current && getTrackLocalSession(current)) ||
                    activeAudioUrlRef.current
                      ? undefined
                      : "anonymous"
                  }
                  ref={audioRef}
                  preload="metadata"
                  onError={handleAudioError}
                  onEnded={playNext}
                  onPlay={() => {
                    ensureIosAudioGraph();
                    setIsPlaying(true);
                  }}
                  onPause={() => setIsPlaying(false)}
                  onTimeUpdate={(event) => {
                    const nextTime = event.currentTarget.currentTime;
                    const safeTime =
                      Number.isFinite(nextTime) && nextTime >= 0 ? nextTime : 0;
                    currentTimeRef.current = safeTime;
                    setCurrentTime(safeTime);
                    if (
                      pendingSeekRef.current === null &&
                      !event.currentTarget.paused &&
                      Date.now() - lastPlaybackSaveTsRef.current >=
                        PLAYBACK_SAVE_INTERVAL_MS
                    ) {
                      pausedPositionRef.current = safeTime;
                      persistPlaybackState({ position: safeTime });
                    }
                  }}
                  onLoadedMetadata={(event) => {
                    const nextDuration = event.currentTarget.duration;
                    const safeDuration =
                      Number.isFinite(nextDuration) && nextDuration > 0
                        ? nextDuration
                        : 0;
                    durationRef.current = safeDuration;
                    setDuration(safeDuration);
                    applyPendingSeek(event.currentTarget, false);
                  }}
                  onCanPlay={(event) => {
                    applyPendingSeek(event.currentTarget, true);
                  }}
                  onDurationChange={(event) => {
                    const nextDuration = event.currentTarget.duration;
                    const safeDuration =
                      Number.isFinite(nextDuration) && nextDuration > 0
                        ? nextDuration
                        : 0;
                    durationRef.current = safeDuration;
                    setDuration(safeDuration);
                  }}
                />

                {/* ── New Playlist Modal ─────────────────────────────────────────────── */}
                {showPlaylistModal && (
                  <div
                    className="modal-backdrop"
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby="modal-title"
                    onKeyDown={(e) => {
                      if (e.key === "Escape") setShowPlaylistModal(false);
                    }}
                    onClick={(e) => {
                      if (e.target === e.currentTarget)
                        setShowPlaylistModal(false);
                    }}
                  >
                    <div className="modal">
                      <div className="modal-header">
                        <h3 id="modal-title">New playlist</h3>
                        <button
                          className="modal-close"
                          onClick={() => setShowPlaylistModal(false)}
                          aria-label="Close"
                        >
                          ✕
                        </button>
                      </div>
                      <form
                        className="modal-body"
                        onSubmit={(e) => {
                          e.preventDefault();
                          confirmCreatePlaylist();
                        }}
                      >
                        <label htmlFor="playlist-name-input">
                          Playlist name
                        </label>
                        <input
                          id="playlist-name-input"
                          className="modal-input"
                          autoFocus
                          placeholder="e.g. Late night vibes"
                          value={newPlaylistName}
                          onChange={(e) => setNewPlaylistName(e.target.value)}
                          maxLength={80}
                        />
                        {modalPendingTrack && (
                          <p
                            style={{
                              margin: 0,
                              color: "#8d9188",
                              fontSize: 12,
                            }}
                          >
                            <i
                              className="fa-solid fa-music"
                              style={{ marginRight: 6, color: "#d8f36a" }}
                            />
                            {trackTitleWithoutExt(modalPendingTrack.name)} will
                            be added automatically.
                          </p>
                        )}
                        <div className="modal-actions">
                          <button
                            type="button"
                            className="modal-btn-cancel"
                            onClick={() => setShowPlaylistModal(false)}
                          >
                            Cancel
                          </button>
                          <button
                            type="submit"
                            className="modal-btn-create"
                            disabled={!newPlaylistName.trim()}
                          >
                            Create playlist
                          </button>
                        </div>
                      </form>
                    </div>
                  </div>
                )}
                {/* ── Add Folder / Path Modal ──────────────────────────────────────── */}
                {showAddSourceModal && (
                  <div
                    className="modal-backdrop"
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby="add-source-modal-title"
                    onKeyDown={(e) => {
                      if (e.key === "Escape") setShowAddSourceModal(false);
                    }}
                    onClick={(e) => {
                      if (e.target === e.currentTarget)
                        setShowAddSourceModal(false);
                    }}
                  >
                    <div className="modal source-modal">
                      <div className="modal-header">
                        <h3 id="add-source-modal-title">Folders &amp; paths</h3>
                        <button
                          type="button"
                          className="modal-close"
                          onClick={() => setShowAddSourceModal(false)}
                          aria-label="Close"
                        >
                          ✕
                        </button>
                      </div>
                      <div className="modal-body source-modal-body">
                        {loadedSources.length > 0 && (
                          <div className="source-modal-section">
                            <label>
                              Connected folders ({loadedSources.length})
                            </label>
                            <ul className="loaded-source-list">
                              {loadedSources.map((src) => (
                                <li className="loaded-source-row" key={src.id}>
                                  <span
                                    className="loaded-source-icon"
                                    aria-hidden="true"
                                  >
                                    <i
                                      className={
                                        src.kind === "local"
                                          ? "fa-solid fa-hard-drive"
                                          : "fa-solid fa-folder-open"
                                      }
                                    />
                                  </span>
                                  <span className="loaded-source-info">
                                    <strong>{src.label}</strong>
                                    <small>
                                      {src.kind === "local"
                                        ? "Offline local"
                                        : src.key}{" "}
                                      · {src.trackCount} songs
                                    </small>
                                  </span>
                                  {loadedSources.length > 1 && (
                                    <button
                                      type="button"
                                      className="local-saved-remove"
                                      title={`Remove ${src.label}`}
                                      aria-label={`Remove ${src.label} from active library`}
                                      onClick={() =>
                                        handleRemoveLoadedSource(src.id)
                                      }
                                    >
                                      <i
                                        className="fa-solid fa-xmark"
                                        aria-hidden="true"
                                      />
                                    </button>
                                  )}
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}

                        <div className="source-modal-section">
                          <label>Connect Google Drive</label>
                          <button
                            type="button"
                            className="gdrive-connect-btn gdrive-connect-btn-compact"
                            disabled={isScanningDrive || isAddingSource}
                            onClick={() => {
                              setShowAddSourceModal(false);
                              openGoogleDriveSheet(true);
                            }}
                          >
                            <span
                              className="gdrive-connect-icon"
                              aria-hidden="true"
                            >
                              <span className="google-g">G</span>
                            </span>
                            <span className="gdrive-connect-copy">
                              <strong>Connect with Google Drive</strong>
                              <small>All audio files or a shared link</small>
                            </span>
                            <i
                              className="fa-solid fa-arrow-right gdrive-connect-arrow"
                              aria-hidden="true"
                            />
                          </button>
                        </div>

                        <div className="source-modal-section">
                          <label>Add from device or Drive apps</label>
                          <div className="local-connect-actions">
                            <button
                              type="button"
                              className="local-folder-btn"
                              disabled={isLoadingLocal || isAddingSource}
                              onClick={() => void handlePickLocalFolder(true)}
                            >
                              <i
                                aria-hidden="true"
                                className={
                                  isLoadingLocal
                                    ? "fa-solid fa-spinner fa-spin"
                                    : "fa-solid fa-folder-plus"
                                }
                              />
                              {isLoadingLocal
                                ? "Scanning folder…"
                                : "Add local folder"}
                            </button>
                            <button
                              type="button"
                              className="local-files-btn"
                              disabled={isLoadingLocal || isAddingSource}
                              onClick={() => {
                                localPickAppendRef.current = true;
                                filesInputRef.current?.click();
                              }}
                            >
                              <i
                                className="fa-solid fa-cloud-arrow-down"
                                aria-hidden="true"
                              />{" "}
                              Files / Drive apps
                            </button>
                          </div>
                        </div>

                        <form
                          className="source-modal-section"
                          onSubmit={(e) => {
                            e.preventDefault();
                            void addMultipleSourceInputs(
                              insidePathInput,
                              true,
                            ).then((ok) => {
                              if (ok) {
                                setInsidePathInput("");
                                setShowAddSourceModal(false);
                              }
                            });
                          }}
                        >
                          <label htmlFor="inside-source-path">
                            Provide folder path(s) or cloud link(s)
                          </label>
                          <textarea
                            id="inside-source-path"
                            className="modal-input modal-textarea"
                            rows={3}
                            value={insidePathInput}
                            onChange={(e) => setInsidePathInput(e.target.value)}
                            placeholder={
                              "D:\\Music\\Rock\nE:\\Podcasts\n/home/user/Music or Drive / OneDrive / Mega link"
                            }
                            spellCheck={false}
                          />
                          <p className="input-hint">
                            Enter one local path or cloud link per line to add
                            multiple folders at once.
                          </p>
                          {addSourceError && (
                            <p
                              className="error-message"
                              role="alert"
                              aria-live="polite"
                            >
                              <i
                                className="fa-solid fa-circle-exclamation"
                                aria-hidden="true"
                              />{" "}
                              <span>{addSourceError}</span>
                            </p>
                          )}
                          {authRequired && (
                            <div className="google-auth-panel">
                              <div>
                                <strong>This Drive folder is private</strong>
                                <span>
                                  Sign in with Google to grant Ownify access.
                                </span>
                              </div>
                              <button
                                type="button"
                                className="google-button"
                                onClick={() => void signInWithGoogle()}
                              >
                                <span className="google-g" aria-hidden="true">
                                  G
                                </span>{" "}
                                Sign in with Google
                              </button>
                            </div>
                          )}
                          <div className="modal-actions source-modal-actions">
                            <button
                              type="button"
                              className="modal-btn-cancel"
                              disabled={
                                isAddingSource || !insidePathInput.trim()
                              }
                              onClick={() => {
                                void addMultipleSourceInputs(
                                  insidePathInput,
                                  false,
                                ).then((ok) => {
                                  if (ok) {
                                    setInsidePathInput("");
                                    setShowAddSourceModal(false);
                                  }
                                });
                              }}
                            >
                              Replace library
                            </button>
                            <button
                              type="submit"
                              className="modal-btn-create"
                              disabled={
                                isAddingSource || !insidePathInput.trim()
                              }
                            >
                              {isAddingSource ? "Adding…" : "Add to library"}
                            </button>
                          </div>
                        </form>

                        {(savedLocalLibraries.length > 0 ||
                          connectionHistory.length > 0) && (
                          <div className="source-modal-section">
                            <label>Quick add saved &amp; recent</label>
                            <div className="source-quick-chips">
                              {savedLocalLibraries.map((lib) => {
                                const alreadyLoaded = loadedSources.some(
                                  (s) => s.id === lib.id,
                                );
                                return (
                                  <button
                                    type="button"
                                    key={lib.id}
                                    className={`subfolder-chip${alreadyLoaded ? " loaded" : ""}`}
                                    disabled={
                                      alreadyLoaded ||
                                      isLoadingLocal ||
                                      isAddingSource
                                    }
                                    onClick={() =>
                                      void handleReopenSavedLocal(
                                        lib.id,
                                        true,
                                        true,
                                      )
                                    }
                                  >
                                    <i
                                      className="fa-solid fa-folder"
                                      aria-hidden="true"
                                    />
                                    {lib.label}
                                    <span>
                                      {alreadyLoaded
                                        ? "Loaded"
                                        : `+ ${lib.trackCount}`}
                                    </span>
                                  </button>
                                );
                              })}
                              {connectionHistory.map((conn) => {
                                const alreadyLoaded = loadedSources.some(
                                  (s) => s.key === conn.url,
                                );
                                return (
                                  <button
                                    type="button"
                                    key={conn.url}
                                    className={`subfolder-chip${alreadyLoaded ? " loaded" : ""}`}
                                    disabled={
                                      alreadyLoaded ||
                                      isLoadingLocal ||
                                      isAddingSource
                                    }
                                    onClick={() => {
                                      setIsAddingSource(true);
                                      void addSource({
                                        url: conn.url,
                                        shareUrl: conn.url,
                                        append: true,
                                      }).finally(() =>
                                        setIsAddingSource(false),
                                      );
                                    }}
                                  >
                                    <i
                                      className="fa-solid fa-link"
                                      aria-hidden="true"
                                    />
                                    {deriveSourceLabel(conn.url)}
                                    <span>
                                      {alreadyLoaded ? "Loaded" : "+ Add"}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )
          }
        />
        <Route
          path="*"
          element={<Navigate to={sourceId ? "/player" : "/login"} replace />}
        />
      </Routes>

      {driveSheetMode !== "closed" && (
        <div
          className="drive-sheet-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="drive-sheet-title"
          onClick={() => {
            if (!isScanningDrive) setDriveSheetMode("closed");
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !isScanningDrive) {
              setDriveSheetMode("closed");
            }
          }}
        >
          <div
            className="drive-sheet"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="drive-sheet-handle" aria-hidden="true" />
            <div className="drive-sheet-header">
              {driveSheetMode === "link" && (
                <button
                  type="button"
                  className="drive-sheet-back"
                  aria-label="Back to options"
                  onClick={() => {
                    setDriveSheetError(null);
                    setAuthRequired(false);
                    setDriveSheetMode("choose");
                  }}
                >
                  <i className="fa-solid fa-arrow-left" aria-hidden="true" />
                </button>
              )}
              <div className="drive-sheet-titles">
                <h3 id="drive-sheet-title">
                  {driveSheetMode === "choose"
                    ? "Connect with Google Drive"
                    : "Connect via Drive link"}
                </h3>
                <p>
                  {driveSheetMode === "choose"
                    ? "Choose how to load your music"
                    : "Paste a public or private Google Drive folder link"}
                </p>
              </div>
              <button
                type="button"
                className="modal-close"
                aria-label="Close"
                disabled={isScanningDrive}
                onClick={() => setDriveSheetMode("closed")}
              >
                <i className="fa-solid fa-xmark" aria-hidden="true" />
              </button>
            </div>

            {driveSheetMode === "choose" ? (
              <div className="drive-sheet-options">
                <button
                  type="button"
                  className="drive-option-card primary"
                  disabled={isScanningDrive}
                  onClick={() =>
                    void signInWithGoogle(ALL_DRIVE_SENTINEL, driveSheetAppend)
                  }
                >
                  <span className="drive-option-icon google" aria-hidden="true">
                    <span className="google-g">G</span>
                  </span>
                  <span className="drive-option-body">
                    <span className="drive-option-title-row">
                      <strong>Sign in with Google</strong>
                      <span className="drive-option-badge">Best</span>
                    </span>
                    <small>
                      Loads all audio files from your Drive with nested folders
                      preserved.
                    </small>
                  </span>
                  <i
                    className="fa-solid fa-chevron-right drive-option-chevron"
                    aria-hidden="true"
                  />
                </button>

                <button
                  type="button"
                  className="drive-option-card"
                  disabled={isScanningDrive}
                  onClick={() => {
                    setDriveSheetError(null);
                    setAuthRequired(false);
                    setDriveSheetMode("link");
                  }}
                >
                  <span className="drive-option-icon" aria-hidden="true">
                    <i className="fa-solid fa-link" />
                  </span>
                  <span className="drive-option-body">
                    <strong>Connect via link</strong>
                    <small>
                      Paste a shared Google Drive folder link (public or
                      private).
                    </small>
                  </span>
                  <i
                    className="fa-solid fa-chevron-right drive-option-chevron"
                    aria-hidden="true"
                  />
                </button>

                {driveSheetError && (
                  <p className="error-message" role="alert" aria-live="polite">
                    <i
                      className="fa-solid fa-circle-exclamation"
                      aria-hidden="true"
                    />{" "}
                    <span>{driveSheetError}</span>
                  </p>
                )}

                <p className="drive-sheet-trust">
                  <i className="fa-solid fa-lock" aria-hidden="true" />{" "}
                  Read-only access · Ownify never modifies or deletes your
                  files.
                </p>
              </div>
            ) : (
              <form
                className="drive-sheet-link-form"
                noValidate
                onSubmit={(e) => {
                  e.preventDefault();
                  const trimmed = driveSheetLink.trim();
                  if (!trimmed) {
                    setDriveSheetError("Paste a Google Drive folder link.");
                    return;
                  }
                  setDriveSheetError(null);
                  setIsScanningDrive(true);
                  void addSource({
                    url: trimmed,
                    shareUrl: trimmed,
                    append: driveSheetAppend,
                  }).finally(() => setIsScanningDrive(false));
                }}
              >
                <label htmlFor="drive-sheet-link-input">
                  Google Drive folder link
                </label>
                <div
                  className={`input-wrap${driveSheetError ? " has-error" : ""}`}
                >
                  <span className="input-icon" aria-hidden="true">
                    <i className="fa-solid fa-link" />
                  </span>
                  <input
                    id="drive-sheet-link-input"
                    type="url"
                    autoFocus
                    autoComplete="url"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    value={driveSheetLink}
                    onChange={(e) => setDriveSheetLink(e.target.value)}
                    placeholder="https://drive.google.com/drive/folders/..."
                  />
                  {driveSheetLink && (
                    <button
                      type="button"
                      className="input-clear-btn"
                      aria-label="Clear link"
                      onClick={() => setDriveSheetLink("")}
                    >
                      <i className="fa-solid fa-xmark" aria-hidden="true" />
                    </button>
                  )}
                </div>

                {driveSheetError && (
                  <p className="error-message" role="alert" aria-live="polite">
                    <i
                      className="fa-solid fa-circle-exclamation"
                      aria-hidden="true"
                    />{" "}
                    <span>{driveSheetError}</span>
                  </p>
                )}

                {authRequired && (
                  <section
                    className="google-auth-panel"
                    aria-live="polite"
                    aria-label="Google sign-in required"
                  >
                    <div>
                      <strong>This folder is private</strong>
                      <span>
                        Sign in with Google to grant Ownify read-only access.
                      </span>
                    </div>
                    <button
                      type="button"
                      className="google-button"
                      onClick={() =>
                        void signInWithGoogle(
                          authFolderId || pendingAuthLink || driveSheetLink,
                          driveSheetAppend,
                        )
                      }
                    >
                      <span className="google-g" aria-hidden="true">
                        G
                      </span>{" "}
                      Sign in with Google
                    </button>
                  </section>
                )}

                <button
                  className="primary-button"
                  type="submit"
                  disabled={isScanningDrive}
                >
                  <span>
                    {isScanningDrive ? "Loading folder…" : "Connect folder"}
                  </span>
                  <i
                    className={
                      isScanningDrive
                        ? "fa-solid fa-spinner fa-spin"
                        : "fa-solid fa-arrow-right"
                    }
                    aria-hidden="true"
                  />
                </button>
              </form>
            )}
          </div>
        </div>
      )}

      {showRevokeModal && (
        <div
          className="drive-sheet-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="revoke-modal-title"
          onClick={() => {
            if (!isRevokingGoogle) setShowRevokeModal(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !isRevokingGoogle) {
              setShowRevokeModal(false);
            }
          }}
        >
          <div className="drive-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="drive-sheet-handle" aria-hidden="true" />
            <div className="drive-sheet-header">
              <div className="drive-sheet-titles">
                <h3 id="revoke-modal-title">Remove Google Drive access?</h3>
                <p>
                  This revokes Ownify&apos;s read-only permission from your
                  Google Account, clears cached tracks from the server, and
                  signs you out of this device.
                </p>
              </div>
              <button
                type="button"
                className="modal-close"
                aria-label="Close"
                disabled={isRevokingGoogle}
                onClick={() => setShowRevokeModal(false)}
              >
                <i className="fa-solid fa-xmark" aria-hidden="true" />
              </button>
            </div>
            <div className="revoke-modal-actions">
              <button
                type="button"
                className="modal-btn-cancel"
                disabled={isRevokingGoogle}
                onClick={() => setShowRevokeModal(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="revoke-confirm-btn"
                disabled={isRevokingGoogle}
                onClick={() => void handleRevokeGoogleAccess()}
              >
                <i
                  className={
                    isRevokingGoogle
                      ? "fa-solid fa-spinner fa-spin"
                      : "fa-solid fa-shield-halved"
                  }
                  aria-hidden="true"
                />{" "}
                {isRevokingGoogle ? "Removing access…" : "Revoke & log out"}
              </button>
            </div>
          </div>
        </div>
      )}

      <OwnifyEcosystemDrawer
        open={showEcosystemDrawer}
        initialTab={ecosystemTab}
        apiBase={API_BASE}
        isAppInstalled={isAppInstalled}
        hasGoogleAuth={hasGoogleAuth}
        googleEmail={userProfile?.email}
        loadedSources={loadedSources}
        loadedTracks={tracks}
        playlists={playlists}
        likedTrackIds={likedTrackIds}
        recentTrackIds={recentTrackIds}
        onClose={() => setShowEcosystemDrawer(false)}
        onConnectDrive={() => {
          setDriveSheetAppend(true);
          setDriveSheetError(null);
          setAuthRequired(false);
          setDriveSheetMode("choose");
        }}
        onUserChange={(nextUser) => {
          if (nextUser) {
            resetAutoSyncState();
            void syncRemotePcLibraryIntoPlayer();
            void autoSyncDeviceTracks({
              apiBase: API_BASE,
              isAppInstalled,
              loadedSources,
              tracks,
              force: true,
            }).catch(() => {});
          } else {
            resetAutoSyncState();
            setRemotePcTrackCount(0);
          }
        }}
        onAddLocalSource={() => void handlePickLocalFolder(true)}
        onClearLibrary={() => {
          setRemotePcTrackCount(0);
          setTracks([]);
          tracksRef.current = [];
          setLoadedSources([]);
          loadedSourcesRef.current = [];
          setCurrent(null);
          setIsPlaying(false);
          setRecentTrackIds([]);
          try {
            localStorage.removeItem(RECENT_TRACKS_KEY);
          } catch {
            // ignore storage errors
          }
          clearPersistedSources();
          if (audioRef.current) {
            audioRef.current.pause();
            audioRef.current.removeAttribute("src");
            audioRef.current.load();
          }
        }}
        onPlayRemoteTrack={(remoteTrack) => {
          void syncRemotePcLibraryIntoPlayer();
          const fakeTrack: Track = {
            providerFileId: `remote:${remoteTrack.id}`,
            remoteUnifiedTrackId: remoteTrack.id,
            name: remoteTrack.name,
            size: remoteTrack.size,
            mimeType: remoteTrack.mimeType,
            folderPath: remoteTrack.folderPath,
          };
          setError(null);
          setDecodingStatus(null);
          setCurrent(fakeTrack);
          setShowMobileQueue(false);
          if (!sourceId || !audioRef.current) {
            pendingRemoteStreamRef.current = remoteTrack.streamUrl;
            setSourceId(`relay:${remoteTrack.id}`);
            navigate("/player");
            return;
          }
          audioRef.current.src = remoteTrack.streamUrl;
          audioRef.current.load();
          void audioRef.current.play().catch((err) => {
            setError(`Remote playback failed: ${(err as Error).message}`);
          });
        }}
      />
    </>
  );
}
