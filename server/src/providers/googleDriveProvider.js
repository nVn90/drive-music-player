import { google } from 'googleapis';
import { boundedRange } from './streamRange.js';

// A "source" for this provider looks like one of:
//   { provider: 'google-drive', folderId }                       (public folder, tried first)
//   { provider: 'google-drive', folderId, refreshToken }         (private folder, after OAuth)
//
// The flow: always try the folder with just an API key first, since a
// folder shared "Anyone with the link" is readable with no user login at
// all. Only if that fails with a permission error do we signal the caller
// to run the OAuth/Picker flow and retry with a refreshToken attached.

export function matches(url) {
  return /drive\.google\.com/.test(url);
}

// Pulls both the folder id AND the resourceKey (if present) out of a pasted
// Drive URL. Older/legacy-shared folders — like the one in this bug report —
// 404 or error with "Missing required parameters" unless the resourceKey
// is forwarded on every request that touches that file/folder.
export function parseFolderLink(urlOrId) {
  const folderMatch = /\/folders\/([a-zA-Z0-9_-]+)/.exec(urlOrId);
  const folderId = folderMatch ? folderMatch[1] : urlOrId; // already a bare id

  let resourceKey;
  try {
    resourceKey = new URL(urlOrId).searchParams.get('resourcekey') || undefined;
  } catch {
    // urlOrId wasn't a full URL (e.g. someone passed a bare folder id) — fine.
  }

  return { folderId, resourceKey };
}

function apiKeyClient() {
  return google.drive({ version: 'v3', auth: process.env.GOOGLE_API_KEY });
}

function oauthClient(refreshToken) {
  const auth = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
  );
  auth.setCredentials({ refresh_token: refreshToken });
  return google.drive({ version: 'v3', auth });
}

// True if the error is Drive telling us "this needs a signed-in user",
// as opposed to a bad folder id, network error, etc.
function isPermissionError(err) {
  const code = err.code || err.response?.status;
  return code === 403 || code === 404;
}

// A 403 can mean several very different things, and only one of them is
// actually "this folder is private." Misreading a config problem as a
// private folder sends people down the wrong fix (building OAuth) when the
// real issue is a two-minute Cloud Console setting.
function classifyDriveError(err) {
  const status = err.code || err.response?.status;
  const reason = err.response?.data?.error?.errors?.[0]?.reason;
  return { status, reason, raw: err.response?.data?.error?.message || err.message };
}

function friendlyConfigError({ status, reason, raw }) {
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

// Thrown when a folder turns out to be private. routes/sources.js catches
// this specifically and tells the client to kick off the OAuth/Picker flow
// instead of just surfacing a generic 400.
export class NeedsAuthError extends Error {
  constructor(folderId) {
    super('This folder is private — sign in with Google to grant access.');
    this.code = 'NEEDS_AUTH';
    this.folderId = folderId;
  }
}

function resourceKeyHeader(folderId, resourceKey) {
  return resourceKey ? { 'X-Goog-Drive-Resource-Keys': `${folderId}/${resourceKey}` } : {};
}

async function driveClientFor(source) {
  const { folderId, resourceKey } = parseFolderLink(source.folderId);
  const rkHeader = resourceKeyHeader(folderId, resourceKey);

  if (source.refreshToken) {
    // Caller already went through OAuth for this source — use it directly.
    return { drive: oauthClient(source.refreshToken), folderId, rkHeader };
  }

  // No token on file yet: assume public, but verify against the actual
  // folder rather than assuming — a quick metadata check is cheap and
  // tells us definitively whether this needs auth.
  try {
    await apiKeyClient().files.get({ fileId: folderId, fields: 'id', headers: rkHeader });
    return { drive: apiKeyClient(), folderId, rkHeader };
  } catch (err) {
    const classified = classifyDriveError(err);
    const configError = friendlyConfigError(classified);
    if (configError) throw configError;
    if (isPermissionError(err)) throw new NeedsAuthError(folderId);
    throw err;
  }
}

export async function listFiles(source) {
  const { drive, folderId, rkHeader } = await driveClientFor(source);
  const res = await drive.files.list({
    q: `'${folderId}' in parents and mimeType contains 'audio/' and trashed = false`,
    fields: 'files(id, name, size, mimeType, resourceKey)',
    pageSize: 1000,
    headers: rkHeader,
  });
  return (res.data.files || []).map((f) => ({
    providerFileId: f.id,
    name: f.name,
    size: Number(f.size || 0),
    mimeType: f.mimeType,
    resourceKey: f.resourceKey,
  }));
}

export async function streamFile(fileRef, range) {
  const { drive } = await driveClientFor(fileRef);
  // A folder resource key cannot be reused for a child file. Only send the
  // file's own key when Drive returned one in the listing response.
  const fileRkHeader = resourceKeyHeader(fileRef.providerFileId, fileRef.resourceKey);
  let res;
  try {
    res = await drive.files.get(
      {
        fileId: fileRef.providerFileId,
        alt: 'media',
        supportsAllDrives: true,
        acknowledgeAbuse: true,
      },
      { responseType: 'stream', headers: { ...fileRkHeader, Range: boundedRange(range) } }
    );
  } catch (err) {
    const status = err.code || err.response?.status;
    const body = typeof err.response?.data === 'string' ? err.response.data : '';
    if (status === 403 && /automated queries|sorry/i.test(body) && !fileRef.refreshToken) {
      throw new NeedsAuthError(fileRef.folderId);
    }
    throw err;
  }
  return {
    stream: res.data,
    contentType: res.headers['content-type'] || 'audio/mpeg',
    contentLength: res.headers['content-length'],
    statusCode: res.status === 206 ? 206 : 200,
    headers: {
      'content-range': res.headers['content-range'],
      'accept-ranges': 'bytes',
    },
  };
}