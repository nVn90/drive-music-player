import fetch from 'node-fetch';
import { boundedRange } from './streamRange.js';
import type { Source, Track, StreamResult } from '../types.js';

// The honest one. This is NOT a real integration with any service — it's a
// best-effort fallback for a single direct-download audio URL (a Dropbox
// link with dl=1, a personal server, an S3 object, etc). It does not browse
// folders, does not handle logins, and will simply fail on links that
// require a session/cookie or that point at an HTML page rather than a file.
//
// This always "matches" last (see providers/index.ts) so it only catches
// links no smarter provider recognized.

interface RewriteRule {
  test: RegExp;
  rewrite: (url: string) => string;
}

const KNOWN_REWRITES: RewriteRule[] = [
  // Dropbox share links serve an HTML preview by default; ?dl=1 forces the
  // raw file instead.
  {
    test: /dropbox\.com\/s\//,
    rewrite: (url) =>
      url.replace('?dl=0', '').concat(url.includes('?') ? '&dl=1' : '?dl=1'),
  },
];

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function matches(_url: string): boolean {
  return true; // catch-all, must stay last in the provider list
}

function rewriteIfKnown(url: string): string {
  const rule = KNOWN_REWRITES.find((r) => r.test.test(url));
  return rule ? rule.rewrite(url) : url;
}

export async function listFiles(source: Source): Promise<Track[]> {
  // A single pasted link is treated as a single track. There's no folder
  // concept here — if the user wants a batch of songs via generic links,
  // they add one source per song, which is a real UX cost worth flagging
  // back to them rather than pretending this scales like Drive does.
  const url = rewriteIfKnown(source.url ?? '');
  const res = await fetch(url, { method: 'HEAD' });
  const contentType = res.headers.get('content-type') ?? '';
  if (!/audio\//.test(contentType)) {
    throw new Error(
      `That link doesn't look like a direct audio file (got content-type "${contentType}"). ` +
        `Generic links only work when they point straight at the file, not a preview page.`
    );
  }
  return [
    {
      providerFileId: url,
      name:
        decodeURIComponent(url.split('/').pop()?.split('?')[0] ?? '') || 'Untitled track',
      size: Number(res.headers.get('content-length') ?? 0),
      mimeType: contentType,
    },
  ];
}

export async function streamFile(
  fileRef: Track & Source & Record<string, unknown>,
  range?: string
): Promise<StreamResult> {
  const res = await fetch(fileRef.providerFileId, { headers: { Range: boundedRange(range) } });
  return {
    stream: res.body as NodeJS.ReadableStream,
    contentType: res.headers.get('content-type') ?? 'audio/mpeg',
    contentLength: res.headers.get('content-length'),
    statusCode: res.status,
    headers: {
      'content-range': res.headers.get('content-range'),
      'accept-ranges': 'bytes',
    },
  };
}
