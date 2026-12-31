export const STREAM_CHUNK_SIZE = 1024 * 1024;

export function boundedRange(
  range: string | undefined,
  chunkSize = STREAM_CHUNK_SIZE,
  totalSize?: number,
): string {
  if (!range) return `bytes=0-${chunkSize - 1}`;
  const trimmed = range.trim();

  // Suffix range: e.g. "bytes=-65536" (commonly sent by MP4/M4A players probing tail moov atoms)
  const suffixMatch = /^bytes=-(\d+)$/i.exec(trimmed);
  if (suffixMatch) {
    const suffixLen = Math.min(Number(suffixMatch[1]), chunkSize);
    if (totalSize && totalSize > 0 && suffixLen > 0) {
      const start = Math.max(0, totalSize - suffixLen);
      const end = totalSize - 1;
      return `bytes=${start}-${end}`;
    }
    return trimmed;
  }

  const match = /^bytes=(\d+)-(\d*)$/i.exec(trimmed);
  if (!match) return `bytes=0-${chunkSize - 1}`;

  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : start + chunkSize - 1;
  const end = Math.min(requestedEnd, start + chunkSize - 1);
  return `bytes=${start}-${end}`;
}
