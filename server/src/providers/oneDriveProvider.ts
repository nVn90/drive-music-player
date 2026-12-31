import fetch from 'node-fetch';
import { boundedRange } from './streamRange.js';
import { isSupportedAudioFile, normalizeAudioMime } from './audioFormats.js';
import type { Source, Track, StreamResult } from '../types.js';

// A "source" for this provider is just: { provider: 'onedrive', shareUrl }
// No user login needed IF the folder was shared as "Anyone with the link".
// We authenticate app-to-app (client credentials) against our own Azure AD
// app registration, then ask Graph to resolve the public link on our behalf.
// This only works for links shared as public/anonymous — private OneDrive
// files would need real per-user OAuth, which is a separate, heavier flow.

export function matches(url: string): boolean {
  return /1drv\.ms|onedrive\.live\.com|-my\.sharepoint\.com/.test(url);
}

function encodeShareUrl(url: string): string {
  // Graph's "shares" endpoint wants a base64 url-safe token, no padding,
  // prefixed with "u!". This is the documented encoding scheme.
  const base64 = Buffer.from(url, 'utf-8').toString('base64');
  return 'u!' + base64.replace(/=+$/, '').replace(/\//g, '_').replace(/\+/g, '-');
}

let cachedToken: string | null = null;
let tokenExpiresAt = 0;

interface TokenResponse {
  access_token: string;
  expires_in: number;
  error?: string;
}

async function getAppToken(): Promise<string> {
  if (cachedToken && Date.now() < tokenExpiresAt) return cachedToken;
  const tenant = process.env.MS_TENANT_ID;
  const res = await fetch(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.MS_CLIENT_ID ?? '',
      client_secret: process.env.MS_CLIENT_SECRET ?? '',
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    }),
  });
  const json = (await res.json()) as TokenResponse;
  if (!res.ok) throw new Error(`MS token error: ${JSON.stringify(json)}`);
  cachedToken = json.access_token;
  tokenExpiresAt = Date.now() + (json.expires_in - 60) * 1000;
  return cachedToken;
}

async function graphGet(path: string): Promise<unknown> {
  const token = await getAppToken();
  const res = await fetch(`https://graph.microsoft.com/v1.0${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Graph error ${res.status}: ${await res.text()}`);
  return res.json() as Promise<Record<string, unknown>>;
}

interface GraphItem {
  id: string;
  name: string;
  size: number;
  folder?: Record<string, unknown>;
  file?: { mimeType?: string };
  children?: GraphItem[];
  parentReference?: { driveId?: string };
  '@microsoft.graph.downloadUrl'?: string;
}

// ── Recursive folder walker ───────────────────────────────────────────────────

async function collectGraphItems(
  item: GraphItem,
  folderPath: string,
  depth = 0
): Promise<Track[]> {
  if (depth > 10) return [];

  // Collect audio files at this level
  const children = item.children ?? [];
  const tracks: Track[] = children
    .filter((f) => f.file && isSupportedAudioFile(f.name, f.file.mimeType))
    .map((f) => ({
      providerFileId: f.id,
      name: f.name,
      size: f.size,
      mimeType: normalizeAudioMime(f.name, f.file?.mimeType),
      driveId: f.parentReference?.driveId,
      folderPath,
    }));

  // Recurse into sub-folders (fetch each with their own $expand=children)
  const subFolders = children.filter((f) => f.folder);
  const subTracks = await Promise.all(
    subFolders.map(async (folder) => {
      const subPath = folderPath
        ? `${folderPath}/${folder.name}`
        : folder.name;
      const driveId = folder.parentReference?.driveId;
      const expanded = (await graphGet(
        `/drives/${driveId}/items/${folder.id}?$expand=children`
      )) as unknown as GraphItem;
      return collectGraphItems(expanded, subPath, depth + 1);
    })
  );

  return [...tracks, ...subTracks.flat()];
}

export async function listFiles(source: Source): Promise<Track[]> {
  const shareId = encodeShareUrl(source.shareUrl ?? '');
  const root = (await graphGet(
    `/shares/${shareId}/driveItem?$expand=children`
  )) as unknown as GraphItem;

  if (root.folder) {
    // Root is a folder — walk its children recursively
    return collectGraphItems(root, '');
  }
  // Root is a single file
  if (root.file && isSupportedAudioFile(root.name, root.file.mimeType)) {
    return [{
      providerFileId: root.id,
      name: root.name,
      size: root.size,
      mimeType: normalizeAudioMime(root.name, root.file.mimeType),
      driveId: root.parentReference?.driveId,
      folderPath: '',
    }];
  }
  return [];
}


export async function streamFile(
  fileRef: Track & Source & Record<string, unknown>,
  range?: string
): Promise<StreamResult> {
  const item = (await graphGet(`/drives/${fileRef.driveId as string}/items/${fileRef.providerFileId}`)) as unknown as GraphItem;
  const downloadUrl = item['@microsoft.graph.downloadUrl'] ?? '';
  const res = await fetch(downloadUrl, { headers: { Range: boundedRange(range) } });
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
