import type { Readable } from 'node:stream';

// ─── Track & Source shapes ──────────────────────────────────────────────────

export interface Track {
  providerFileId: string;
  name: string;
  size: number;
  mimeType: string;
  resourceKey?: string;
  shareUrl?: string;
  driveId?: string;
  /** Slash-separated path of parent folder(s) relative to the root, e.g. "Rock/2024". Empty for root-level files. */
  folderPath?: string;
}


export interface Source {
  id: string;
  provider: string;
  url?: string;
  folderId?: string;
  shareUrl?: string;
  refreshToken?: string;
}

/** What a provider's streamFile() must return. */
export interface StreamResult {
  stream: Readable | NodeJS.ReadableStream;
  contentType: string;
  contentLength?: string | number | null;
  statusCode: number;
  headers?: Record<string, string | undefined | null>;
}

/** The contract every provider must satisfy. */
export interface Provider {
  matches(url: string): boolean;
  listFiles(source: Source & Record<string, unknown>): Promise<Track[]>;
  streamFile(fileRef: Track & Source & Record<string, unknown>, range?: string): Promise<StreamResult>;
}

