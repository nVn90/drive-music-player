/**
 * Every provider implements the same contract:
 *
 *   matches(url)                → boolean, "can this provider handle this link?"
 *   listFiles(source)           → [{ providerFileId, name, size, mimeType }]
 *   streamFile(fileRef, range)  → { stream, contentType, contentLength, statusCode, headers }
 *
 * This is the whole trick: the rest of the app (routes, DB, player) never
 * knows or cares which cloud a song came from. Add a new host by writing
 * one file that satisfies this contract and registering it below.
 */

import * as googleDrive from './googleDriveProvider.js';
import * as oneDrive from './oneDriveProvider.js';
import * as mega from './megaProvider.js';
import * as local from './localProvider.js';
import * as genericLink from './genericLinkProvider.js';
import type { Provider } from '../types.js';

interface ProviderEntry {
  id: string;
  impl: Provider;
}

// Order matters: more specific matchers first, genericLink is the catch-all.
const providers: ProviderEntry[] = [
  { id: 'google-drive', impl: googleDrive as unknown as Provider },
  { id: 'onedrive',    impl: oneDrive    as unknown as Provider },
  { id: 'mega',        impl: mega        as unknown as Provider },
  { id: 'local',       impl: local       as unknown as Provider },
  { id: 'generic',     impl: genericLink as unknown as Provider }, // always matches last, best-effort
];

export function detectProvider(url: string): string | null {
  for (const p of providers) {
    if (p.impl.matches(url)) return p.id;
  }
  return null;
}

export function getProvider(id: string): Provider {
  const p = providers.find((p) => p.id === id);
  if (!p) throw new Error(`Unknown provider: ${id}`);
  return p.impl;
}

export function listProviderIds(): string[] {
  return providers.map((p) => p.id);
}
