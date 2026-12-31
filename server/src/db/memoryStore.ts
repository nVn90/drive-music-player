// Deliberately dumb in-memory store so you can validate the end-to-end flow
// today without standing up Postgres first. Swap this module for real DB
// calls once the provider logic is proven — every route imports from here,
// so that's the only file that needs to change.

import type { Source, Track } from '../types.js';

const sources = new Map<string, Source>();           // sourceId → source
const tracksBySource = new Map<string, Track[]>();   // sourceId → tracks

export interface ParsedMetadata {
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
  picture?: {
    format: string;
    data: Buffer | Uint8Array;
  };
}

const trackMetadata = new Map<string, ParsedMetadata>(); // trackId -> parsed metadata object

let nextId = 1;

export function addSource(providerId: string, fields: Omit<Source, 'id' | 'provider'>): Source {
  const id = String(nextId++);
  const source: Source = { id, provider: providerId, ...fields };
  sources.set(id, source);
  return source;
}

export function getSource(id: string): Source {
  const source = sources.get(id);
  if (!source) throw new Error(`No source with id ${id}`);
  return source;
}

export function listSources(): Source[] {
  return Array.from(sources.values());
}

export function cacheTracks(sourceId: string, tracks: Track[]): void {
  tracksBySource.set(sourceId, tracks);
}

export function getTracks(sourceId: string): Track[] {
  return tracksBySource.get(sourceId) ?? [];
}

export function findTrack(sourceId: string, trackId: string): Track {
  const tracks = getTracks(sourceId);
  const track = tracks.find((t) => t.providerFileId === trackId);
  if (!track) throw new Error(`No track ${trackId} in source ${sourceId}`);
  return track;
}

export function setMetadata(trackId: string, data: ParsedMetadata): void {
  trackMetadata.set(trackId, data);
}

export function getMetadata(trackId: string): ParsedMetadata | undefined {
  return trackMetadata.get(trackId);
}

export function removeSource(sourceId: string): boolean {
  const existed = sources.delete(sourceId);
  const tracks = tracksBySource.get(sourceId) ?? [];
  for (const track of tracks) {
    trackMetadata.delete(track.providerFileId);
  }
  tracksBySource.delete(sourceId);
  return existed;
}

export function removeSourcesByRefreshToken(refreshToken: string): number {
  let removed = 0;
  for (const [id, source] of sources.entries()) {
    if (source.refreshToken === refreshToken) {
      if (removeSource(id)) removed += 1;
    }
  }
  return removed;
}
