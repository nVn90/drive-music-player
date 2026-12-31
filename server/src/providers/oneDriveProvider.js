import fetch from 'node-fetch';
import { boundedRange } from './streamRange.js';

// A "source" for this provider is just: { provider: 'onedrive', shareUrl }
// No user login needed IF the folder was shared as "Anyone with the link".
// We authenticate app-to-app (client credentials) against our own Azure AD
// app registration, then ask Graph to resolve the public link on our behalf.
// This only works for links shared as public/anonymous — private OneDrive
// files would need real per-user OAuth, which is a separate, heavier flow.

export function matches(url) {
  return /1drv\.ms|onedrive\.live\.com|-my\.sharepoint\.com/.test(url);
}

function encodeShareUrl(url) {
  // Graph's "shares" endpoint wants a base64 url-safe token, no padding,
  // prefixed with "u!". This is the documented encoding scheme.
  const base64 = Buffer.from(url, 'utf-8').toString('base64');
  return 'u!' + base64.replace(/=+$/, '').replace(/\//g, '_').replace(/\+/g, '-');
}

let cachedToken = null;
let tokenExpiresAt = 0;

async function getAppToken() {
  if (cachedToken && Date.now() < tokenExpiresAt) return cachedToken;
  const tenant = process.env.MS_TENANT_ID;
  const res = await fetch(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.MS_CLIENT_ID,
      client_secret: process.env.MS_CLIENT_SECRET,
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`MS token error: ${JSON.stringify(json)}`);
  cachedToken = json.access_token;
  tokenExpiresAt = Date.now() + (json.expires_in - 60) * 1000;
  return cachedToken;
}

async function graphGet(path) {
  const token = await getAppToken();
  const res = await fetch(`https://graph.microsoft.com/v1.0${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Graph error ${res.status}: ${await res.text()}`);
  return res.json();
}

export async function listFiles(source) {
  const shareId = encodeShareUrl(source.shareUrl);
  const root = await graphGet(`/shares/${shareId}/driveItem?$expand=children`);
  const children = root.folder ? root.children || [] : [root];
  return children
    .filter((f) => f.file && /audio\//.test(f.file.mimeType || ''))
    .map((f) => ({
      providerFileId: f.id,
      name: f.name,
      size: f.size,
      mimeType: f.file.mimeType,
      // Stash the drive id so we can re-fetch a fresh download URL later —
      // Graph's @microsoft.graph.downloadUrl expires after a short window.
      driveId: f.parentReference?.driveId,
    }));
}

export async function streamFile(fileRef, range) {
  const item = await graphGet(`/drives/${fileRef.driveId}/items/${fileRef.providerFileId}`);
  const downloadUrl = item['@microsoft.graph.downloadUrl'];
  const res = await fetch(downloadUrl, { headers: { Range: boundedRange(range) } });
  return {
    stream: res.body,
    contentType: res.headers.get('content-type') || 'audio/mpeg',
    contentLength: res.headers.get('content-length'),
    statusCode: res.status,
    headers: {
      'content-range': res.headers.get('content-range'),
      'accept-ranges': 'bytes',
    },
  };
}
