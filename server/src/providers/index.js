/**
 * Every provider implements the same contract:
 *
 *   matches(url)                -> boolean, "can this provider handle this link?"
 *   listFiles(source)           -> [{ providerFileId, name, size, mimeType }]
 *   streamFile(fileRef, range)  -> { stream, contentType, contentLength, statusCode, headers }
 *
 * This is the whole trick: the rest of the app (routes, DB, player) never
 * knows or cares which cloud a song came from. Add a new host by writing
 * one file that satisfies this contract and registering it below.
 */

import * as googleDrive from './googleDriveProvider.js';
import * as oneDrive from './oneDriveProvider.js';
import * as mega from './megaProvider.js';
import * as genericLink from './genericLinkProvider.js';

// Order matters: more specific matchers first, genericLink is the catch-all.
const providers = [
  { id: 'google-drive', impl: googleDrive },
  { id: 'onedrive', impl: oneDrive },
  { id: 'mega', impl: mega },
  { id: 'generic', impl: genericLink }, // always matches last, best-effort
];

export function detectProvider(url) {
  for (const p of providers) {
    if (p.impl.matches(url)) return p.id;
  }
  return null;
}

export function getProvider(id) {
  const p = providers.find((p) => p.id === id);
  if (!p) throw new Error(`Unknown provider: ${id}`);
  return p.impl;
}

export function listProviderIds() {
  return providers.map((p) => p.id);
}
