import { File } from 'megajs';
import { STREAM_CHUNK_SIZE } from './streamRange.js';
import { isSupportedAudioFile, normalizeAudioMime } from './audioFormats.js';
import type { Source, Track, StreamResult } from '../types.js';

// Mega public share links carry their own decryption key in the URL
// fragment (after #), so anonymous folder/file access needs no OAuth at all.
// e.g. https://mega.nz/folder/AbCd1234#xyzKEY...
//
// Caveat worth knowing up front: Mega streams are decrypted client-side as
// they download, so true HTTP Range seeking is limited — megajs supports a
// byte offset via { start }, but seeking near the end of a large file means
// decrypting from that offset forward, not an instant jump. Fine for songs
// (a few MB), noticeable on long audiobooks.

export function matches(url: string): boolean {
  return /mega\.nz\/(folder|file)\//.test(url);
}

// megajs lacks official TS typings — these cover what we actually use.
interface MegaNode {
  nodeId?: string;
  downloadId?: string[];
  name?: string;
  size: number;
  children?: MegaNode[];
  loadAttributes(): Promise<void>;
  download(opts: { start: number; end: number }): NodeJS.ReadableStream;
}

// ── Recursive folder walker ───────────────────────────────────────────────────

function collectMegaNodes(
  nodes: MegaNode[],
  shareUrl: string,
  folderPath: string,
  depth = 0
): Track[] {
  if (depth > 10) return [];
  const tracks: Track[] = [];
  for (const n of nodes) {
    if (n.children) {
      // It's a folder — recurse into it
      const subPath = folderPath ? `${folderPath}/${n.name ?? ''}` : (n.name ?? '');
      tracks.push(...collectMegaNodes(n.children, shareUrl, subPath, depth + 1));
    } else if (isSupportedAudioFile(n.name)) {
      tracks.push({
        providerFileId: n.nodeId ?? n.downloadId?.join(':') ?? '',
        name: n.name ?? '',
        size: n.size,
        mimeType: normalizeAudioMime(n.name),
        shareUrl,
        folderPath,
      });
    }
  }
  return tracks;
}

/** Depth-first search for a node by providerFileId anywhere in the tree. */
function findMegaNode(nodes: MegaNode[], providerFileId: string): MegaNode | undefined {
  for (const n of nodes) {
    const id = n.nodeId ?? n.downloadId?.join(':');
    if (id === providerFileId) return n;
    if (n.children) {
      const found = findMegaNode(n.children, providerFileId);
      if (found) return found;
    }
  }
  return undefined;
}

export async function listFiles(source: Source): Promise<Track[]> {
  const root = File.fromURL(source.shareUrl ?? '') as unknown as MegaNode;
  await root.loadAttributes();

  if (root.children) {
    // It's a folder link — walk the full tree
    return collectMegaNodes(root.children, source.shareUrl ?? '', '');
  }
  // It's a single file link
  if (isSupportedAudioFile(root.name)) {
    return [{
      providerFileId: root.nodeId ?? root.downloadId?.join(':') ?? '',
      name: root.name ?? '',
      size: root.size,
      mimeType: normalizeAudioMime(root.name),
      shareUrl: source.shareUrl,
      folderPath: '',
    }];
  }
  return [];
}

export async function streamFile(
  fileRef: Track & Source & Record<string, unknown>,
  range?: string
): Promise<StreamResult> {
  const root = File.fromURL(fileRef.shareUrl ?? '') as unknown as MegaNode;
  await root.loadAttributes();

  // Find the target node anywhere in the tree (supports nested folders)
  let node: MegaNode;
  if (root.children) {
    node = findMegaNode(root.children, fileRef.providerFileId) ?? root;
  } else {
    node = root;
  }

  const startByte = parseRangeStart(range, node.size);
  const endByte = Math.min(startByte + STREAM_CHUNK_SIZE - 1, Math.max(0, node.size - 1));
  const stream = node.download({ start: startByte, end: endByte });

  return {
    stream,
    contentType: normalizeAudioMime(node.name, fileRef.mimeType),
    contentLength: node.size > 0 ? endByte - startByte + 1 : 0,
    statusCode: 206,
    headers: {
      'content-range': `bytes ${startByte}-${endByte}/${node.size}`,
      'accept-ranges': 'bytes',
    },
  };
}

function parseRangeStart(range: string | undefined, totalSize: number): number {
  if (!range) return 0;
  const suffixMatch = /^bytes=-(\d+)$/i.exec(range.trim());
  if (suffixMatch && totalSize > 0) {
    return Math.max(0, totalSize - Number(suffixMatch[1]));
  }
  const match = /bytes=(\d+)-/.exec(range);
  return match ? Number(match[1]) : 0;
}
