// Deliberately dumb in-memory store so you can validate the end-to-end flow
// today without standing up Postgres first. Swap this module for real DB
// calls once the provider logic is proven — every route imports from here,
// so that's the only file that needs to change.

const sources = new Map(); // sourceId -> { id, provider, ...providerFields }
const tracksBySource = new Map(); // sourceId -> [track, ...]
const trackMetadata = new Map(); // trackId -> parsed metadata object
let nextId = 1;

export function addSource(providerId, fields) {
  const id = String(nextId++);
  const source = { id, provider: providerId, ...fields };
  sources.set(id, source);
  return source;
}

export function getSource(id) {
  const source = sources.get(id);
  if (!source) throw new Error(`No source with id ${id}`);
  return source;
}

export function listSources() {
  return Array.from(sources.values());
}

export function cacheTracks(sourceId, tracks) {
  tracksBySource.set(sourceId, tracks);
}

export function getTracks(sourceId) {
  return tracksBySource.get(sourceId) || [];
}

export function findTrack(sourceId, trackId) {
  const tracks = getTracks(sourceId);
  const track = tracks.find((t) => t.providerFileId === trackId);
  if (!track) throw new Error(`No track ${trackId} in source ${sourceId}`);
  return track;
}

export function setMetadata(trackId, data) {
  trackMetadata.set(trackId, data);
}

export function getMetadata(trackId) {
  return trackMetadata.get(trackId);
}
