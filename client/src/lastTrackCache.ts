/**
 * Single-song on-device cache stored in IndexedDB.
 *
 * Strictly keeps at most ONE track (the most recently played remote song) under
 * the fixed key "current" so playing a new song automatically overwrites and
 * replaces the previous one — zero unbounded disk usage on either server or
 * device.
 */

const DB_NAME = 'hymnora-last-track';
const DB_VERSION = 1;
const STORE_NAME = 'lastTrack';
const RECORD_KEY = 'current';

// Skip caching unusually large lossless files (> 60 MB) to stay friendly to
// mobile storage quotas and cellular data.
export const MAX_LAST_TRACK_BYTES = 60 * 1024 * 1024;

interface CachedLastTrackRecord {
  id: string;
  cacheKey: string;
  trackName: string;
  mimeType: string;
  blob: Blob;
  savedAt: number;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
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
    request.onerror = () =>
      reject(request.error ?? new Error('Failed to open last-track cache'));
  });
}

export async function getCachedLastTrack(cacheKey: string): Promise<Blob | null> {
  if (!cacheKey) return null;
  try {
    const db = await openDb();
    return await new Promise<Blob | null>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(RECORD_KEY);
      req.onsuccess = () => {
        const record = req.result as CachedLastTrackRecord | undefined;
        if (record && record.cacheKey === cacheKey && record.blob instanceof Blob) {
          resolve(record.blob);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
      tx.onerror = () => db.close();
    });
  } catch {
    return null;
  }
}

export async function saveCachedLastTrack(
  cacheKey: string,
  trackName: string,
  mimeType: string,
  blob: Blob,
): Promise<boolean> {
  if (!cacheKey || blob.size === 0 || blob.size > MAX_LAST_TRACK_BYTES) {
    return false;
  }
  try {
    const db = await openDb();
    return await new Promise<boolean>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const record: CachedLastTrackRecord = {
        id: RECORD_KEY,
        cacheKey,
        trackName,
        mimeType,
        blob,
        savedAt: Date.now(),
      };
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => {
        db.close();
        resolve(true);
      };
      tx.onerror = () => {
        db.close();
        resolve(false);
      };
    });
  } catch {
    return false;
  }
}

export async function clearCachedLastTrack(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    });
  } catch {
    // ignore storage errors on cleanup
  }
}
