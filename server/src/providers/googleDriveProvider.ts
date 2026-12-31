import { google, type drive_v3 } from 'googleapis';
import { boundedRange } from './streamRange.js';
import { isSupportedAudioFile, normalizeAudioMime } from './audioFormats.js';
import type { Source, Track, StreamResult } from '../types.js';

// A "source" for this provider looks like one of:
//   { provider: 'google-drive', folderId }                       (public folder, tried first)
//   { provider: 'google-drive', folderId, refreshToken }         (private folder, after OAuth)
//
// The flow: always try the folder with just an API key first, since a
// folder shared "Anyone with the link" is readable with no user login at
// all. Only if that fails with a permission error do we signal the caller
// to run the OAuth/Picker flow and retry with a refreshToken attached.

export function matches(url: string): boolean {
  return /drive\.google\.com/.test(url);
}

// Pulls both the folder id AND the resourceKey (if present) out of a pasted
// Drive URL. Older/legacy-shared folders — like the one in this bug report —
// 404 or error with "Missing required parameters" unless the resourceKey
// is forwarded on every request that touches that file/folder.
export function parseFolderLink(urlOrId: string): { folderId: string; resourceKey?: string } {
  const folderMatch = /\/folders\/([a-zA-Z0-9_-]+)/.exec(urlOrId);
  const folderId = folderMatch ? folderMatch[1] : urlOrId; // already a bare id

  let resourceKey: string | undefined;
  try {
    resourceKey = new URL(urlOrId).searchParams.get('resourcekey') ?? undefined;
  } catch {
    // urlOrId wasn't a full URL (e.g. someone passed a bare folder id) — fine.
  }

  return { folderId, resourceKey };
}

function apiKeyClient(): drive_v3.Drive {
  return google.drive({ version: 'v3', auth: process.env.GOOGLE_API_KEY });
}

function oauthClient(refreshToken: string): drive_v3.Drive {
  const auth = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
  );
  auth.setCredentials({ refresh_token: refreshToken });
  return google.drive({ version: 'v3', auth });
}

interface DriveError extends Error {
  code?: number;
  response?: {
    status?: number;
    data?: {
      error?: {
        message?: string;
        errors?: Array<{ reason?: string }>;
      };
    };
  };
}

// True if the error is Drive telling us "this needs a signed-in user",
// as opposed to a bad folder id, network error, etc.
function isPermissionError(err: DriveError): boolean {
  const code = err.code ?? err.response?.status;
  return code === 403 || code === 404;
}

interface ClassifiedDriveError {
  status: number | undefined;
  reason: string | undefined;
  raw: string;
}

// A 403 can mean several very different things, and only one of them is
// actually "this folder is private." Misreading a config problem as a
// private folder sends people down the wrong fix (building OAuth) when the
// real issue is a two-minute Cloud Console setting.
function classifyDriveError(err: DriveError): ClassifiedDriveError {
  const status = err.code ?? err.response?.status;
  const reason = err.response?.data?.error?.errors?.[0]?.reason;
  return { status, reason, raw: err.response?.data?.error?.message ?? err.message };
}

function friendlyConfigError({ status, reason, raw }: ClassifiedDriveError): Error | null {
  if (reason === 'accessNotConfigured') {
    return new Error(
      'The Google Drive API is not enabled for this API key\'s project. ' +
      'Fix: Google Cloud Console > APIs & Services > Library > enable "Google Drive API".'
    );
  }
  if (reason === 'keyInvalid' || reason === 'badRequest' || status === 400) {
    return new Error(
      `GOOGLE_API_KEY looks invalid or malformed (Google said: "${raw}"). ` +
      'Double-check the key was copied in full and is not the OAuth client secret.'
    );
  }
  if (reason === 'forbidden' && /referer|referrer/i.test(raw)) {
    return new Error(
      'This API key is restricted to specific HTTP referrers, which blocks ' +
      'server-to-server requests (they send no referrer at all). Fix: Cloud ' +
      'Console > Credentials > this key > Application restrictions > switch ' +
      'to "None" or "IP addresses" for server use.'
    );
  }
  return null; // genuinely looks like a private-file permission issue
}

// Thrown when a folder turns out to be private. routes/sources.ts catches
// this specifically and tells the client to kick off the OAuth/Picker flow
// instead of just surfacing a generic 400.
export class NeedsAuthError extends Error {
  code = 'NEEDS_AUTH' as const;
  folderId: string;
  constructor(folderId: string) {
    super('This folder is private — sign in with Google to grant access.');
    this.folderId = folderId;
  }
}

function resourceKeyHeader(fileId: string, resourceKey?: string): Record<string, string> {
  return resourceKey ? { 'X-Goog-Drive-Resource-Keys': `${fileId}/${resourceKey}` } : {};
}

interface DriveClientContext {
  drive: drive_v3.Drive;
  folderId: string;
  rkHeader: Record<string, string>;
}

async function driveClientFor(source: Source): Promise<DriveClientContext> {
  const { folderId, resourceKey } = parseFolderLink(source.folderId ?? '');
  const rkHeader = resourceKeyHeader(folderId, resourceKey);

  if (source.refreshToken) {
    // Caller already went through OAuth for this source — use it directly.
    return { drive: oauthClient(source.refreshToken), folderId, rkHeader };
  }

  // No token on file yet: assume public, but verify against the actual
  // folder rather than assuming — a quick metadata check is cheap and
  // tells us definitively whether this needs auth.
  try {
    const metaDrive = apiKeyClient() as unknown as {
      files: { get(p: Record<string, unknown>): Promise<unknown> };
    };
    await metaDrive.files.get({ fileId: folderId, fields: 'id', headers: rkHeader });
    return { drive: apiKeyClient(), folderId, rkHeader };

  } catch (err: unknown) {
    const driveErr = err as DriveError;
    const classified = classifyDriveError(driveErr);
    const configError = friendlyConfigError(classified);
    if (configError) throw configError;
    if (isPermissionError(driveErr)) throw new NeedsAuthError(folderId);
    throw err;
  }
}

// ── Typed Drive shim ─────────────────────────────────────────────────────────
// googleapis overloads don't cleanly support custom 'headers' in params, so
// we cast to a simpler shape that satisfies TS without lying about behaviour.
type SimpleDrive = {
  files: {
    list(params: Record<string, unknown>): Promise<{
      data: { files?: Array<Record<string, string | undefined>> };
    }>;
  };
};

function asSimpleDrive(drive: drive_v3.Drive): SimpleDrive {
  return drive as unknown as SimpleDrive;
}

// ── Recursive folder walker ───────────────────────────────────────────────────

async function collectAudioFiles(
  drive: SimpleDrive,
  folderId: string,
  rkHeader: Record<string, string>,
  folderPath: string,
  depth = 0
): Promise<Track[]> {
  // Guard against deeply nested or circular structures
  if (depth > 10) return [];

  // Fetch files and subfolders in parallel for speed (filtering audio by MIME or extension
  // catches formats like .wav/.flac/.opus/.ogg that Drive occasionally tags non-audio/*)
  const [filesRes, folderRes] = await Promise.all([
    drive.files.list({
      q: `'${folderId}' in parents and mimeType != 'application/vnd.google-apps.folder' and trashed = false`,
      fields: 'files(id, name, size, mimeType, resourceKey)',
      pageSize: 1000,
      headers: rkHeader,
    }),
    drive.files.list({
      q: `'${folderId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
      fields: 'files(id, name)',
      pageSize: 200,
      headers: rkHeader,
    }),
  ]);

  // Map audio files at this level
  const tracks: Track[] = (filesRes.data.files ?? [])
    .filter((f) => isSupportedAudioFile(f['name'], f['mimeType']))
    .map((f) => ({
      providerFileId: f['id'] ?? '',
      name: f['name'] ?? '',
      size: Number(f['size'] ?? 0),
      mimeType: normalizeAudioMime(f['name'], f['mimeType']),
      resourceKey: f['resourceKey'],
      folderPath,
    }));

  // Recurse into each subfolder
  const subFolders = folderRes.data.files ?? [];
  const subTracks = await Promise.all(
    subFolders.map((folder) => {
      const subPath = folderPath
        ? `${folderPath}/${folder['name'] ?? ''}`
        : (folder['name'] ?? '');
      return collectAudioFiles(drive, folder['id'] ?? '', rkHeader, subPath, depth + 1);
    })
  );

  return [...tracks, ...subTracks.flat()];
}

export async function listFiles(source: Source): Promise<Track[]> {
  const { drive, folderId, rkHeader } = await driveClientFor(source);
  return collectAudioFiles(asSimpleDrive(drive), folderId, rkHeader, '');
}


export async function streamFile(
  fileRef: Track & Source & Record<string, unknown>,
  range?: string
): Promise<StreamResult> {
  const { drive } = await driveClientFor(fileRef);
  // A folder resource key cannot be reused for a child file. Only send the
  // file's own key when Drive returned one in the listing response.
  const fileRkHeader = resourceKeyHeader(fileRef.providerFileId, fileRef.resourceKey);
  // googleapis stream overload must be called through unknown to satisfy TS overload resolution
  interface StreamResponse {
    data: NodeJS.ReadableStream;
    headers: Record<string, string>;
    status: number;
  }
  const streamDrive = drive as unknown as {
    files: {
      get(params: Record<string, unknown>, opts: Record<string, unknown>): Promise<StreamResponse>;
    };
  };
  let res: StreamResponse;
  try {
    res = await streamDrive.files.get(
      {
        fileId: fileRef.providerFileId,
        alt: 'media',
        supportsAllDrives: true,
        acknowledgeAbuse: true,
      },
      { responseType: 'stream', headers: { ...fileRkHeader, Range: boundedRange(range) } }
    );
  } catch (err: unknown) {
    const driveErr = err as DriveError;
    const status = driveErr.code ?? driveErr.response?.status;
    const body = typeof driveErr.response?.data === 'string' ? (driveErr.response.data as string) : '';
    if (status === 403 && /automated queries|sorry/i.test(body) && !fileRef.refreshToken) {
      throw new NeedsAuthError(fileRef.folderId ?? '');
    }
    throw err;
  }
  return {
    stream: res.data,
    contentType: res.headers['content-type'] ?? 'audio/mpeg',
    contentLength: res.headers['content-length'],
    statusCode: res.status === 206 ? 206 : 200,
    headers: {
      'content-range': res.headers['content-range'],
      'accept-ranges': 'bytes',
    },
  };
}
