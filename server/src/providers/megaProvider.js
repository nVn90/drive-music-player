import { File } from 'megajs';
import { STREAM_CHUNK_SIZE } from './streamRange.js';

// Mega public share links carry their own decryption key in the URL
// fragment (after #), so anonymous folder/file access needs no OAuth at all.
// e.g. https://mega.nz/folder/AbCd1234#xyzKEY...
//
// Caveat worth knowing up front: Mega streams are decrypted client-side as
// they download, so true HTTP Range seeking is limited — megajs supports a
// byte offset via { start }, but seeking near the end of a large file means
// decrypting from that offset forward, not an instant jump. Fine for songs
// (a few MB), noticeable on long audiobooks.

export function matches(url) {
  return /mega\.nz\/(folder|file)\//.test(url);
}

export async function listFiles(source) {
  const root = File.fromURL(source.shareUrl);
  await root.loadAttributes();

  const nodes = root.children ? root.children : [root];
  return nodes
    .filter((n) => /\.(mp3|m4a|flac|wav|ogg)$/i.test(n.name || ''))
    .map((n) => ({
      providerFileId: n.nodeId || n.downloadId?.join(':'),
      name: n.name,
      size: n.size,
      mimeType: guessMime(n.name),
      // megajs needs the full share URL + node handle to re-derive a File
      // instance later, so keep both on the fileRef.
      shareUrl: source.shareUrl,
    }));
}

export async function streamFile(fileRef, range) {
  const root = File.fromURL(fileRef.shareUrl);
  await root.loadAttributes();
  const node = root.children
    ? root.children.find((c) => (c.nodeId || c.downloadId?.join(':')) === fileRef.providerFileId)
    : root;

  const startByte = parseRangeStart(range);
  const endByte = Math.min(startByte + STREAM_CHUNK_SIZE - 1, node.size - 1);
  const stream = node.download({ start: startByte, end: endByte });

  return {
    stream,
    contentType: guessMime(node.name),
    contentLength: startByte ? node.size - startByte : node.size,
    statusCode: 206,
    headers: {
      'content-range': `bytes ${startByte}-${endByte}/${node.size}`,
      'accept-ranges': 'bytes',
    },
  };
}

function parseRangeStart(range) {
  if (!range) return 0;
  const match = /bytes=(\d+)-/.exec(range);
  return match ? Number(match[1]) : 0;
}

function guessMime(name = '') {
  if (/\.mp3$/i.test(name)) return 'audio/mpeg';
  if (/\.m4a$/i.test(name)) return 'audio/mp4';
  if (/\.flac$/i.test(name)) return 'audio/flac';
  if (/\.wav$/i.test(name)) return 'audio/wav';
  if (/\.ogg$/i.test(name)) return 'audio/ogg';
  return 'application/octet-stream';
}
