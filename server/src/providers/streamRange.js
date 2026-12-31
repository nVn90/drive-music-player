export const STREAM_CHUNK_SIZE = 1024 * 1024;

export function boundedRange(range, chunkSize = STREAM_CHUNK_SIZE) {
  if (!range) return `bytes=0-${chunkSize - 1}`;
  const match = /^bytes=(\d+)-(\d*)$/i.exec(range);
  if (!match) return `bytes=0-${chunkSize - 1}`;

  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : start + chunkSize - 1;
  const end = Math.min(requestedEnd, start + chunkSize - 1);
  return `bytes=${start}-${end}`;
}