import { parseBlob } from 'music-metadata';

export interface LocalTrackItem {
  providerFileId: string;
  name: string;
  size: number;
  mimeType: string;
  folderPath: string;
}

export interface SavedLocalLibraryMeta {
  id: string;
  label: string;
  kind: 'fsa' | 'idb';
  trackCount: number;
  savedAt: number;
}

export interface LocalLibrarySession {
  id: string;
  label: string;
  kind: 'fsa' | 'idb';
  isFileOnly?: boolean;
  tracks: LocalTrackItem[];
  persisted: boolean;
  getFile: (providerFileId: string, options?: { fresh?: boolean }) => Promise<File | null>;
}

export interface ExtractedLocalMetadata {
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

interface StoredFsaLibrary {
  id: string;
  label: string;
  kind: 'fsa';
  handle: FileSystemDirectoryHandle;
  trackCount: number;
  savedAt: number;
}

interface StoredIdbTrack extends LocalTrackItem {
  /** Legacy raw File handle (may become unreadable after iOS PWA restart). */
  file?: File;
  /** Owned audio bytes stored in IndexedDB so playback survives iOS PWA restarts. */
  data?: ArrayBuffer;
}

interface StoredIdbLibrary {
  id: string;
  label: string;
  kind: 'idb';
  isFileOnly?: boolean;
  trackCount: number;
  savedAt: number;
  tracks: StoredIdbTrack[];
}

type StoredLibraryRecord = StoredFsaLibrary | StoredIdbLibrary;

interface DirectoryPickerWindow extends Window {
  showDirectoryPicker?: (options?: {
    id?: string;
    mode?: 'read' | 'readwrite';
  }) => Promise<FileSystemDirectoryHandle>;
}

type PermissionCapableDirectoryHandle = FileSystemDirectoryHandle & {
  queryPermission?: (descriptor: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (descriptor: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
  entries: () => AsyncIterableIterator<[string, FileSystemHandle]>;
};

const DB_NAME = 'cloudsound-offline';
const DB_VERSION = 1;
const STORE_NAME = 'libraries';

const AUDIO_EXTENSIONS: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.wave': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.spx': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.m4b': 'audio/mp4',
  '.m4p': 'audio/mp4',
  '.m4r': 'audio/mp4',
  '.aac': 'audio/aac',
  '.adts': 'audio/aac',
  '.webm': 'audio/webm',
  '.wma': 'audio/x-ms-wma',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
  '.aifc': 'audio/aiff',
  '.alac': 'audio/mp4',
  '.amr': 'audio/amr',
  '.3gp': 'audio/3gpp',
  '.3g2': 'audio/3gpp2',
  '.caf': 'audio/x-caf',
  '.wv': 'audio/wavpack',
  '.ape': 'audio/ape',
  '.mpc': 'audio/x-musepack',
  '.dsf': 'audio/dsd',
  '.dff': 'audio/dsd',
  '.ac3': 'audio/ac3',
  '.eac3': 'audio/eac3',
  '.dts': 'audio/vnd.dts',
  '.tta': 'audio/tta',
  '.tak': 'audio/tak',
  '.shn': 'audio/shorten',
  '.ra': 'audio/x-realaudio',
  '.ram': 'audio/x-pn-realaudio',
  '.au': 'audio/basic',
  '.snd': 'audio/basic',
  '.voc': 'audio/x-voc',
  '.mka': 'audio/x-matroska',
  '.mp2': 'audio/mpeg',
  '.mp1': 'audio/mpeg',
  '.ofr': 'audio/x-ofr',
  '.ofs': 'audio/x-ofs',
  '.mlp': 'audio/mlp',
  '.thd': 'audio/truehd',
  '.oma': 'audio/x-oma',
  '.aa3': 'audio/x-oma',
  '.ac4': 'audio/ac4',
  '.awb': 'audio/amr-wb',
};

const SKIPPED_DIR_NAMES = new Set(['.git', '$RECYCLE.BIN', 'System Volume Information', '.Trash', '.Trashes']);

export function supportsDirectoryPicker(): boolean {
  return typeof (window as DirectoryPickerWindow).showDirectoryPicker === 'function';
}

function getExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

function isSupportedAudio(name: string, mimeType?: string): boolean {
  if (getExtension(name) in AUDIO_EXTENSIONS) return true;
  const normalized = (mimeType ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'audio/x-mpegurl' || normalized === 'audio/mpegurl') {
    return false;
  }
  return (
    normalized.startsWith('audio/') ||
    normalized === 'application/ogg' ||
    normalized === 'application/x-flac'
  );
}

export function resolveAudioMimeType(name: string, mimeType?: string): string {
  const byExt = AUDIO_EXTENSIONS[getExtension(name)];
  if (byExt) return byExt;
  const normalized = (mimeType ?? '').trim().toLowerCase();
  if (normalized === 'audio/x-wav' || normalized === 'audio/wave' || normalized === 'audio/vnd.wave') {
    return 'audio/wav';
  }
  if (normalized === 'application/ogg') return 'audio/ogg';
  if (normalized === 'application/x-flac') return 'audio/flac';
  if (normalized.startsWith('audio/')) return normalized;
  return 'audio/mpeg';
}

function resolveMimeType(name: string, mimeType?: string): string {
  return resolveAudioMimeType(name, mimeType);
}

function openOfflineDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this browser.'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open offline database'));
  });
}

async function putRecord(record: StoredLibraryRecord): Promise<boolean> {
  try {
    const db = await openOfflineDb();
    return await new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => {
        db.close();
        resolve(true);
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error ?? new Error('Failed to save offline library'));
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error ?? new Error('Failed to save offline library'));
      };
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'QuotaExceededError') {
      return false;
    }
    console.warn('Could not persist offline library in IndexedDB:', err);
    return false;
  }
}

async function getRecord(id: string): Promise<StoredLibraryRecord | undefined> {
  const db = await openOfflineDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(id);
    req.onsuccess = () => resolve(req.result as StoredLibraryRecord | undefined);
    req.onerror = () => reject(req.error ?? new Error('Failed to read offline library'));
    tx.oncomplete = () => db.close();
    tx.onerror = () => db.close();
    tx.onabort = () => db.close();
  });
}

export async function listSavedLocalLibraries(): Promise<SavedLocalLibraryMeta[]> {
  try {
    const db = await openOfflineDb();
    const records = await new Promise<StoredLibraryRecord[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve((req.result as StoredLibraryRecord[]) ?? []);
      req.onerror = () => reject(req.error ?? new Error('Failed to list offline libraries'));
      tx.oncomplete = () => db.close();
      tx.onerror = () => db.close();
      tx.onabort = () => db.close();
    });
    return records
      .map(({ id, label, kind, trackCount, savedAt }) => ({
        id,
        label,
        kind,
        trackCount,
        savedAt,
      }))
      .sort((a, b) => b.savedAt - a.savedAt);
  } catch {
    return [];
  }
}

export async function removeSavedLocalLibrary(id: string): Promise<void> {
  const db = await openOfflineDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error ?? new Error('Failed to remove offline library'));
    };
    tx.onabort = () => {
      db.close();
      reject(tx.error ?? new Error('Failed to remove offline library'));
    };
  });
}

async function scanDirectoryHandle(
  dirHandle: FileSystemDirectoryHandle,
  rootName: string
): Promise<{ tracks: LocalTrackItem[]; fileHandles: Map<string, FileSystemFileHandle> }> {
  const tracks: LocalTrackItem[] = [];
  const fileHandles = new Map<string, FileSystemFileHandle>();

  async function walk(currentDir: FileSystemDirectoryHandle, folderPath: string, depth: number): Promise<void> {
    if (depth > 32) return;
    const entries: Array<[string, FileSystemHandle]> = [];
    for await (const entry of (currentDir as PermissionCapableDirectoryHandle).entries()) {
      entries.push(entry);
    }
    entries.sort((a, b) =>
      a[0].localeCompare(b[0], undefined, { numeric: true, sensitivity: 'base' })
    );

    for (const [name, handle] of entries) {
      if (handle.kind === 'directory') {
        if (SKIPPED_DIR_NAMES.has(name)) continue;
        const nextFolderPath = folderPath ? `${folderPath}/${name}` : name;
        await walk(handle as FileSystemDirectoryHandle, nextFolderPath, depth + 1);
      } else if (handle.kind === 'file') {
        if (!isSupportedAudio(name)) continue;
        const fileHandle = handle as FileSystemFileHandle;
        let size = 0;
        let mimeType = resolveMimeType(name);
        try {
          const file = await fileHandle.getFile();
          size = file.size;
          mimeType = resolveMimeType(name, file.type);
        } catch {
          // Keep extension-based fallback
        }
        const relPath = folderPath ? `${folderPath}/${name}` : name;
        const providerFileId = `${rootName}/${relPath}`;
        fileHandles.set(providerFileId, fileHandle);
        tracks.push({
          providerFileId,
          name,
          size,
          mimeType,
          folderPath,
        });
      }
    }
  }

  await walk(dirHandle, '', 0);
  return { tracks, fileHandles };
}

export async function isLocalFileReadable(file: File): Promise<boolean> {
  if (file.size === 0) return false;
  try {
    await file.slice(0, Math.min(file.size, 64)).arrayBuffer();
    return true;
  } catch {
    return false;
  }
}

function materializeStoredTrackFile(match: StoredIdbTrack): File | null {
  if (match.data instanceof ArrayBuffer && match.data.byteLength > 0) {
    return new File([match.data], match.name, {
      type: match.mimeType || resolveMimeType(match.name),
    });
  }
  if (match.file instanceof File) {
    return match.file;
  }
  if (match.file && typeof (match.file as Blob).slice === 'function') {
    return new File([match.file], match.name, {
      type: match.mimeType || (match.file as Blob).type || resolveMimeType(match.name),
    });
  }
  return null;
}

async function getIdbTrackFile(
  libraryId: string,
  providerFileId: string,
): Promise<File | null> {
  try {
    const record = await getRecord(libraryId);
    if (!record || record.kind !== 'idb') return null;
    const match = record.tracks.find((t) => t.providerFileId === providerFileId);
    if (!match) return null;
    return materializeStoredTrackFile(match);
  } catch {
    return null;
  }
}

async function getFsaHandleFile(
  libraryId: string,
  label: string,
  dirHandle: FileSystemDirectoryHandle,
  fileHandle: FileSystemFileHandle | undefined,
  checkPermission: boolean,
): Promise<File | null> {
  const permHandle = dirHandle as PermissionCapableDirectoryHandle;
  if (checkPermission && permHandle.queryPermission) {
    const state = await permHandle.queryPermission({ mode: 'read' });
    if (state !== 'granted') {
      throw new LocalPermissionError(libraryId, label);
    }
  }
  if (!fileHandle) return null;
  try {
    return await fileHandle.getFile();
  } catch (err: unknown) {
    const name = (err as { name?: string })?.name;
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      throw new LocalPermissionError(libraryId, label);
    }
    throw err;
  }
}

export async function openLocalDirectoryPicker(): Promise<LocalLibrarySession> {
  const picker = (window as DirectoryPickerWindow).showDirectoryPicker;
  if (!picker) {
    throw new Error('Directory picker is not supported in this browser.');
  }

  const handle = await picker({ id: 'cloudsound-music', mode: 'read' });
  const rootName = handle.name || 'Local Folder';
  const { tracks, fileHandles } = await scanDirectoryHandle(handle, rootName);

  if (tracks.length === 0) {
    throw new Error(`No supported audio files found inside "${rootName}".`);
  }

  const id = `local-fsa:${rootName}`;
  const persisted = await putRecord({
    id,
    label: rootName,
    kind: 'fsa',
    handle,
    trackCount: tracks.length,
    savedAt: Date.now(),
  });

  return {
    id,
    label: rootName,
    kind: 'fsa',
    isFileOnly: false,
    tracks,
    persisted,
    getFile: async (providerFileId: string, options?: { fresh?: boolean }) =>
      getFsaHandleFile(
        id,
        rootName,
        handle,
        fileHandles.get(providerFileId),
        Boolean(options?.fresh),
      ),
  };
}

export async function openLocalFileList(fileList: FileList): Promise<LocalLibrarySession> {
  const files = Array.from(fileList);
  const audioFiles = files.filter((file) => isSupportedAudio(file.name, file.type));

  if (audioFiles.length === 0) {
    throw new Error('No supported audio files found in the selected files or folder.');
  }

  const firstRel = (audioFiles[0] as File & { webkitRelativePath?: string }).webkitRelativePath ?? '';
  const hasFolderStructure = audioFiles.some((file) => {
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath ?? '';
    return rel.includes('/');
  });
  const isFileOnly = !hasFolderStructure;
  const rootName = hasFolderStructure ? firstRel.split('/')[0] : 'Loose Audio Files';
  const id = isFileOnly ? `local-idb-files:${Date.now()}` : `local-idb:${rootName}`;

  const storedTracks: StoredIdbTrack[] = [];
  const fileMap = new Map<string, File>();

  for (const file of audioFiles) {
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || '';
    const parts = rel ? rel.split('/').filter(Boolean) : [];
    // If webkitRelativePath is "RootFolder/Sub/Nested/track.mp3", strip RootFolder and filename
    const folderPath = parts.length > 2 ? parts.slice(1, -1).join('/') : '';
    const relInsideRoot = parts.length > 1 ? parts.slice(1).join('/') : file.name;
    const providerFileId = isFileOnly ? `${id}/${relInsideRoot}` : `${rootName}/${relInsideRoot}`;
    const mimeType = resolveMimeType(file.name, file.type);

    // Copy into an owned ArrayBuffer so WebKit / iOS Safari persists real bytes
    // in IndexedDB instead of a temporary <input type="file"> reference that
    // becomes unreadable once the PWA is swiped away and reopened.
    let data: ArrayBuffer | undefined;
    try {
      data = await file.arrayBuffer();
    } catch {
      data = undefined;
    }

    const size = data ? data.byteLength : file.size;
    fileMap.set(providerFileId, data ? new File([data], file.name, { type: mimeType }) : file);
    storedTracks.push({
      providerFileId,
      name: file.name,
      size,
      mimeType,
      folderPath,
      ...(data ? { data } : { file }),
    });
  }

  storedTracks.sort((a, b) => {
    const pathCmp = a.folderPath.localeCompare(b.folderPath, undefined, { numeric: true, sensitivity: 'base' });
    if (pathCmp !== 0) return pathCmp;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });

  const tracks: LocalTrackItem[] = storedTracks.map(({ file: _file, data: _data, ...meta }) => meta);

  const persisted = await putRecord({
    id,
    label: rootName,
    kind: 'idb',
    isFileOnly,
    trackCount: tracks.length,
    savedAt: Date.now(),
    tracks: storedTracks,
  });

  // Release duplicated in-memory File/ArrayBuffer copies once safely stored in IndexedDB
  // so large libraries don't bloat mobile Safari RAM.
  if (persisted) {
    fileMap.clear();
  }

  return {
    id,
    label: rootName,
    kind: 'idb',
    isFileOnly,
    tracks,
    persisted,
    getFile: async (providerFileId: string, options?: { fresh?: boolean }) => {
      if (persisted) {
        const storedFile = await getIdbTrackFile(id, providerFileId);
        if (storedFile && (await isLocalFileReadable(storedFile))) {
          return storedFile;
        }
      }
      const memFile = fileMap.get(providerFileId) ?? null;
      if (!options?.fresh && memFile && (await isLocalFileReadable(memFile))) {
        return memFile;
      }
      return memFile;
    },
  };
}

export class LocalPermissionError extends Error {
  code = 'NEEDS_LOCAL_PERMISSION' as const;
  libraryId: string;
  label: string;
  constructor(libraryId: string, label: string) {
    super(`Permission needed to reopen "${label}".`);
    this.libraryId = libraryId;
    this.label = label;
  }
}

export async function restoreSavedLocalLibrary(
  id: string,
  requestPermission = false
): Promise<LocalLibrarySession> {
  const record = await getRecord(id);
  if (!record) {
    throw new Error('Saved local folder was not found on this device.');
  }

  if (record.kind === 'fsa') {
    const permHandle = record.handle as PermissionCapableDirectoryHandle;
    let state: PermissionState = 'granted';
    if (permHandle.queryPermission) {
      state = await permHandle.queryPermission({ mode: 'read' });
    }
    if (state !== 'granted') {
      if (!requestPermission || !permHandle.requestPermission) {
        throw new LocalPermissionError(record.id, record.label);
      }
      state = await permHandle.requestPermission({ mode: 'read' });
      if (state !== 'granted') {
        throw new LocalPermissionError(record.id, record.label);
      }
    }

    const { tracks, fileHandles } = await scanDirectoryHandle(record.handle, record.label);
    if (tracks.length === 0) {
      throw new Error(`No supported audio files found inside "${record.label}".`);
    }

    await putRecord({
      ...record,
      trackCount: tracks.length,
      savedAt: Date.now(),
    });

    return {
      id: record.id,
      label: record.label,
      kind: 'fsa',
      isFileOnly: false,
      tracks,
      persisted: true,
      getFile: async (providerFileId: string, options?: { fresh?: boolean }) =>
        getFsaHandleFile(
          record.id,
          record.label,
          record.handle,
          fileHandles.get(providerFileId),
          Boolean(options?.fresh),
        ),
    };
  }

  const tracks: LocalTrackItem[] = record.tracks.map(({ file: _file, data: _data, ...meta }) => meta);

  return {
    id: record.id,
    label: record.label,
    kind: 'idb',
    isFileOnly:
      record.isFileOnly ??
      (record.id.startsWith('local-idb-files:') || record.label === 'Local Audio Files'),
    tracks,
    persisted: true,
    getFile: async (providerFileId: string, _options?: { fresh?: boolean }) => {
      return getIdbTrackFile(record.id, providerFileId);
    },
  };
}

function cleanTextTag(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || /^nan$/i.test(trimmed)) return undefined;
  return trimmed;
}

function cleanYearTag(yearValue: unknown, dateValue?: unknown): number | undefined {
  if (typeof yearValue === 'number' && Number.isFinite(yearValue) && yearValue > 0 && yearValue <= 9999) {
    return Math.trunc(yearValue);
  }
  const source = typeof yearValue === 'string' ? yearValue : typeof dateValue === 'string' ? dateValue : '';
  const trimmed = source.trim();
  if (!trimmed || /^nan$/i.test(trimmed)) return undefined;
  const fourDigitMatch = trimmed.match(/\b(1\d{3}|2\d{3})\b/);
  if (fourDigitMatch) {
    return Number(fourDigitMatch[1]);
  }
  const parsed = Number(trimmed);
  if (Number.isFinite(parsed) && parsed > 0 && parsed <= 9999) {
    return Math.trunc(parsed);
  }
  return undefined;
}

export async function extractLocalTrackMetadata(file: File): Promise<ExtractedLocalMetadata> {
  try {
    const metadata = await parseBlob(file, { duration: true, skipCovers: false });
    const picture = metadata.common.picture?.[0];
    let artUrl: string | undefined;
    if (picture) {
      const bytes = new Uint8Array(picture.data);
      const blob = new Blob([bytes], { type: picture.format || 'image/jpeg' });
      artUrl = URL.createObjectURL(blob);
    }
    const cleanGenres = (metadata.common.genre ?? [])
      .map((g) => cleanTextTag(g))
      .filter((g): g is string => Boolean(g));
    return {
      title: cleanTextTag(metadata.common.title),
      artist: cleanTextTag(metadata.common.artist),
      album: cleanTextTag(metadata.common.album),
      genre: cleanGenres.length > 0 ? cleanGenres : undefined,
      year: cleanYearTag(metadata.common.year, metadata.common.date),
      codec: cleanTextTag(metadata.format.codec),
      lossless: metadata.format.lossless,
      sampleRate: metadata.format.sampleRate,
      bitsPerSample: metadata.format.bitsPerSample,
      bitrate: metadata.format.bitrate,
      numberOfChannels: metadata.format.numberOfChannels,
      hasArt: Boolean(artUrl),
      artUrl,
    };
  } catch {
    return {};
  }
}
