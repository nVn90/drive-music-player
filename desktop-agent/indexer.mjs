import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';

/**
 * Approved-folder local music indexer & sandboxed range reader for the
 * optional Ownify Desktop Agent.
 *
 * Security invariants:
 *  - Only files inside explicitly approved root folders are indexed or read.
 *  - Emits opaque base64url IDs — raw absolute OS paths are never exposed.
 *  - Every read verifies canonical `realpath` containment inside the root
 *    directory so `..`, absolute overrides, and escaping symlinks are blocked.
 */

const AUDIO_EXT_MIMES = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.wave': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.m4a': 'audio/mp4',
  '.alac': 'audio/mp4',
  '.aac': 'audio/aac',
  '.webm': 'audio/webm',
  '.wma': 'audio/x-ms-wma',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
  '.wv': 'audio/wavpack',
  '.ape': 'audio/ape',
  '.dsf': 'audio/dsd',
  '.dff': 'audio/dsd',
};

const SKIPPED_DIRS = new Set(['.git', '$RECYCLE.BIN', 'System Volume Information', '.Trash', '.Trashes']);

function makeOpaqueFileId(rootId, relPosix) {
  return Buffer.from(`${rootId}:${relPosix}`, 'utf8').toString('base64url');
}

function parseOpaqueFileId(fileId) {
  const decoded = Buffer.from(String(fileId ?? ''), 'base64url').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon <= 0) throw new Error('Invalid file identifier.');
  return {
    rootId: decoded.slice(0, colon),
    relPosix: decoded.slice(colon + 1),
  };
}

async function computePartialFingerprint(filePath, size) {
  // Fast deterministic fingerprint: SHA-256 of size + first 64 KiB + last 64 KiB.
  const hash = crypto.createHash('sha256');
  hash.update(String(size));
  const handle = await fs.open(filePath, 'r');
  try {
    const headLen = Math.min(size, 65536);
    const head = Buffer.alloc(headLen);
    if (headLen > 0) {
      await handle.read(head, 0, headLen, 0);
      hash.update(head);
    }
    if (size > 65536) {
      const tailLen = Math.min(size - 65536, 65536);
      const tail = Buffer.alloc(tailLen);
      await handle.read(tail, 0, tailLen, size - tailLen);
      hash.update(tail);
    }
  } finally {
    await handle.close();
  }
  return `sha256:${hash.digest('hex')}`;
}

export class ApprovedFolderIndex {
  constructor() {
    /** @type {Map<string, { id: string, realRoot: string, label: string }>} */
    this.roots = new Map();
    /** @type {Map<string, { rootId: string, relPosix: string, size: number, mimeType: string }>} */
    this.allowedFiles = new Map();
  }

  async approveFolder(folderPath, label) {
    const realRoot = await fs.realpath(path.resolve(folderPath));
    const stat = await fs.stat(realRoot);
    if (!stat.isDirectory()) {
      throw new Error('Approved path must be a directory.');
    }
    const id = crypto.createHash('sha256').update(realRoot, 'utf8').digest('hex').slice(0, 12);
    this.roots.set(id, { id, realRoot, label: label || path.basename(realRoot) || 'Music' });
    return { id, label: this.roots.get(id).label };
  }

  async scanApprovedFolders({ includeFingerprint = false, maxDepth = 32 } = {}) {
    const tracks = [];
    this.allowedFiles.clear();

    for (const root of this.roots.values()) {
      const visited = new Set();

      const walk = async (currentDir, depth) => {
        if (depth > maxDepth) return;
        let canonical;
        try {
          canonical = await fs.realpath(currentDir);
        } catch {
          return;
        }
        if (visited.has(canonical)) return;
        visited.add(canonical);

        // Containment check on every traversed directory
        const relDirCheck = path.relative(root.realRoot, canonical);
        if (relDirCheck.startsWith('..') || path.isAbsolute(relDirCheck)) return;

        let entries;
        try {
          entries = await fs.readdir(canonical, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

        for (const entry of entries) {
          const candidate = path.join(canonical, entry.name);
          if (entry.isDirectory()) {
            if (SKIPPED_DIRS.has(entry.name)) continue;
            await walk(candidate, depth + 1);
            continue;
          }
          if (!entry.isFile()) continue;

          const ext = path.extname(entry.name).toLowerCase();
          const mimeType = AUDIO_EXT_MIMES[ext];
          if (!mimeType) continue;

          const stat = await fs.stat(candidate);
          const relPosix = path.relative(root.realRoot, candidate).split(path.sep).join('/');
          const dirPosix = path.posix.dirname(relPosix);
          const folderPath = dirPosix === '.' ? '' : dirPosix;
          const externalFileId = makeOpaqueFileId(root.id, relPosix);

          let fingerprint;
          if (includeFingerprint) {
            try {
              fingerprint = await computePartialFingerprint(candidate, stat.size);
            } catch {
              fingerprint = undefined;
            }
          }

          this.allowedFiles.set(externalFileId, {
            rootId: root.id,
            relPosix,
            size: stat.size,
            mimeType,
          });

          tracks.push({
            externalFileId,
            name: entry.name,
            size: stat.size,
            mimeType,
            folderPath,
            lastModified: Math.floor(stat.mtimeMs),
            ...(fingerprint ? { fingerprint } : {}),
          });
        }
      };

      await walk(root.realRoot, 0);
    }

    return tracks;
  }

  async resolveApprovedFilePath(fileId) {
    const parsed = parseOpaqueFileId(fileId);
    const root = this.roots.get(parsed.rootId);
    if (!root) {
      throw new Error('File belongs to an unapproved or removed folder.');
    }

    const candidate = path.resolve(root.realRoot, ...parsed.relPosix.split('/'));
    const realTarget = await fs.realpath(candidate);
    const rel = path.relative(root.realRoot, realTarget);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('Path traversal rejected: file is outside approved folder.');
    }

    const ext = path.extname(realTarget).toLowerCase();
    const mimeType = AUDIO_EXT_MIMES[ext];
    if (!mimeType) {
      throw new Error('Unsupported or disallowed file type.');
    }

    return { realTarget, mimeType };
  }

  async openRangeStream(fileId, start = 0, maxBytes = 65536) {
    const { realTarget, mimeType } = await this.resolveApprovedFilePath(fileId);
    const stat = await fs.stat(realTarget);
    const safeStart = Math.max(0, Math.min(Number(start) || 0, Math.max(0, stat.size - 1)));
    const safeLen = Math.max(1, Math.min(Number(maxBytes) || 65536, 1024 * 1024));
    const safeEnd = Math.min(stat.size - 1, safeStart + safeLen - 1);

    return {
      stream: stat.size === 0 ? null : createReadStream(realTarget, { start: safeStart, end: safeEnd }),
      start: safeStart,
      end: stat.size === 0 ? 0 : safeEnd,
      totalSize: stat.size,
      mimeType,
    };
  }
}
