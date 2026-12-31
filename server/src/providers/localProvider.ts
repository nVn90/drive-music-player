import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { boundedRange } from './streamRange.js';
import { mimeTypeForAudioExtension, normalizeAudioMime } from './audioFormats.js';
import type { Source, StreamResult, Track } from '../types.js';

const SKIPPED_DIRS = new Set(['$RECYCLE.BIN', 'System Volume Information', '.Trash', '.Trashes']);
const MAX_DEPTH = 32;

function stripSurroundingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function matches(url: string): boolean {
  const cleaned = stripSurroundingQuotes(url);
  if (!cleaned) return false;
  return (
    /^file:\/\//i.test(cleaned) ||
    /^[a-zA-Z]:([/\\]|$)/.test(cleaned) ||
    /^\\\\/.test(cleaned) ||
    /^\//.test(cleaned) ||
    /^~([/\\]|$)/.test(cleaned) ||
    /^\.\.?([/\\]|$)/.test(cleaned)
  );
}

export function resolveLocalPath(raw: string): string {
  const cleaned = stripSurroundingQuotes(raw);
  if (!cleaned) {
    throw new Error('Please enter a valid local folder path.');
  }
  if (/^file:\/\//i.test(cleaned)) {
    return path.resolve(fileURLToPath(cleaned));
  }
  if (cleaned === '~' || cleaned.startsWith('~/') || cleaned.startsWith('~\\')) {
    return path.resolve(os.homedir(), cleaned.slice(2));
  }
  return path.resolve(cleaned);
}

function mimeTypeForFile(fileName: string): string | null {
  return mimeTypeForAudioExtension(fileName);
}

async function collectAudioFiles(
  dirPath: string,
  rootPath: string,
  visitedDirs: Set<string>,
  tracks: Track[],
  depth = 0
): Promise<void> {
  if (depth > MAX_DEPTH) return;

  let canonicalDir: string;
  try {
    canonicalDir = await fs.realpath(dirPath);
  } catch {
    return;
  }
  if (visitedDirs.has(canonicalDir)) return;
  visitedDirs.add(canonicalDir);

  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  entries.sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  );

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) continue;
      await collectAudioFiles(fullPath, rootPath, visitedDirs, tracks, depth + 1);
      continue;
    }

    let isFile = entry.isFile();
    let size = 0;
    if (entry.isSymbolicLink()) {
      try {
        const targetStat = await fs.stat(fullPath);
        if (targetStat.isDirectory()) {
          if (!SKIPPED_DIRS.has(entry.name)) {
            await collectAudioFiles(fullPath, rootPath, visitedDirs, tracks, depth + 1);
          }
          continue;
        }
        isFile = targetStat.isFile();
        size = targetStat.size;
      } catch {
        continue;
      }
    }

    if (!isFile) continue;
    const mimeType = mimeTypeForFile(entry.name);
    if (!mimeType) continue;

    if (size === 0) {
      try {
        const stat = await fs.stat(fullPath);
        size = stat.size;
      } catch {
        continue;
      }
    }

    const relPosix = path.relative(rootPath, fullPath).split(path.sep).join('/');
    const dirPosix = path.posix.dirname(relPosix);
    const folderPath = dirPosix === '.' ? '' : dirPosix;

    tracks.push({
      providerFileId: Buffer.from(relPosix, 'utf8').toString('base64url'),
      name: entry.name,
      size,
      mimeType,
      folderPath,
    });
  }
}

export async function listFiles(source: Source): Promise<Track[]> {
  const rawInput = source.url ?? source.shareUrl ?? source.folderId ?? '';
  const rootPath = resolveLocalPath(rawInput);

  let rootStat;
  try {
    rootStat = await fs.stat(rootPath);
  } catch {
    throw new Error(`Local path not found: ${rootPath}`);
  }

  if (rootStat.isFile()) {
    const fileName = path.basename(rootPath);
    const mimeType = mimeTypeForFile(fileName);
    if (!mimeType) {
      throw new Error(`Unsupported audio file type: ${fileName}`);
    }
    return [
      {
        providerFileId: Buffer.from(fileName, 'utf8').toString('base64url'),
        name: fileName,
        size: rootStat.size,
        mimeType,
        folderPath: '',
      },
    ];
  }

  if (!rootStat.isDirectory()) {
    throw new Error(`Local path is not a folder or audio file: ${rootPath}`);
  }

  const tracks: Track[] = [];
  await collectAudioFiles(rootPath, rootPath, new Set<string>(), tracks);
  if (tracks.length === 0) {
    throw new Error(`No supported audio files found inside ${rootPath}`);
  }
  return tracks;
}

export async function streamFile(
  fileRef: Track & Source & Record<string, unknown>,
  range?: string
): Promise<StreamResult> {
  const rawInput = fileRef.url ?? fileRef.shareUrl ?? fileRef.folderId ?? '';
  const rootPath = resolveLocalPath(rawInput);
  const rootStat = await fs.stat(rootPath);

  let targetPath: string;
  if (rootStat.isFile()) {
    targetPath = rootPath;
  } else {
    const relPosix = Buffer.from(fileRef.providerFileId, 'base64url').toString('utf8');
    targetPath = path.resolve(rootPath, ...relPosix.split('/'));
    const relCheck = path.relative(rootPath, targetPath);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new Error('Invalid local track path');
    }
  }

  const fileStat = await fs.stat(targetPath);
  const totalSize = fileStat.size;
  const contentType = normalizeAudioMime(targetPath, fileRef.mimeType);

  if (totalSize === 0) {
    return {
      stream: Readable.from([]),
      contentType,
      contentLength: 0,
      statusCode: 200,
      headers: { 'accept-ranges': 'bytes' },
    };
  }

  const effectiveRange = boundedRange(range, undefined, totalSize);
  const match = /^bytes=(\d+)-(\d+)$/i.exec(effectiveRange);
  const start = Math.min(Number(match?.[1] ?? 0), totalSize - 1);
  const end = Math.max(start, Math.min(Number(match?.[2] ?? totalSize - 1), totalSize - 1));
  const contentLength = end - start + 1;

  return {
    stream: createReadStream(targetPath, { start, end }),
    contentType,
    contentLength,
    statusCode: 206,
    headers: {
      'content-range': `bytes ${start}-${end}/${totalSize}`,
      'accept-ranges': 'bytes',
    },
  };
}
