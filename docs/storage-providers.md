# Storage Providers

Ownify separates **track identity** from **physical storage location** through a unified provider contract.

## Provider Interface

Defined in `server/src/providers/contract.ts` and mirrored on the client in `client/src/providers/musicSource.ts`:

```typescript
export type AvailabilityStatus =
  | 'available'
  | 'remote'
  | 'unavailable'
  | 'syncing'
  | 'reconnecting';

export interface MusicSource {
  readonly id: string;
  readonly providerId: string;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  listFiles(): Promise<MusicFile[]>;
  getMetadata(fileId: string): Promise<MusicMetadata>;
  getPlaybackSource(fileId: string): Promise<PlaybackSource>;
  getAvailability(): Promise<AvailabilityStatus>;
}
```

## Supported Providers

| Provider ID | Scope | Same-Device | Cross-Device | Notes |
| --- | --- | --- | --- | --- |
| `local-browser` | Browser/PWA File System Access API & IndexedDB | Yes | No (browser sandbox) | Preserves owned `ArrayBuffer` bytes on iOS PWA |
| `local` | Server-hosted local path (dev / self-hosted) | Yes | Via server | Path-traversal protected via `path.relative` check |
| `google-drive` | Authenticated Google Drive + public shared folder links | Yes | Yes | Uses HTTP `Range` streaming; supports PKCE & encrypted refresh tokens |
| `onedrive` | Public "Anyone with the link" shares | Yes | Yes | Uses Microsoft Graph app credentials |
| `mega` | Public `mega.nz` folder/file links | Yes | Yes | Client-side decryption; approximate seek on long files |
| `generic` | Direct audio URLs (e.g., Dropbox `?dl=1`, S3) | Yes | Yes | Single file per link; requires `audio/*` `Content-Type` |
| `remote-desktop` | Approved folders on a registered Ownify Desktop Agent | Yes (local) | Yes (when agent online) | Delivered over WebRTC + TURN relay fallback |

## Unified Provider Wrapping

The existing server providers (`matches`, `listFiles`, `streamFile`) remain the single source of truth for cloud/local I/O. `server/src/providers/contract.ts` wraps them into the `MusicSource` abstraction without duplicating any provider-specific logic.

## Duplicate Detection

When ingesting files into the unified library (`ownifyStore.upsertSourceTracks`):

1. If an explicit content fingerprint (e.g., SHA-256 hash from Desktop Agent) matches an existing track for the same user, reuse that `UnifiedTrack` ID and attach a new `SourceFileRef`.
2. Otherwise, compute a soft identity key from normalized `title` + `artist` + bucketed `duration` (if available) + `size` (when non-zero). **Identical filenames alone are never merged.**
3. A single `UnifiedTrack` may hold multiple `SourceFileRef` entries (e.g., local + Google Drive + home desktop), allowing the playback resolver to prefer the best available source.

## Adding a New Provider

1. Implement the `Provider` contract (`matches`, `listFiles`, `streamFile`) in `server/src/providers/<name>Provider.ts`.
2. Register it in `server/src/providers/index.ts` before the `generic` catch-all.
3. Map any provider-specific credentials through `StorageConnection` encrypted with AES-256-GCM.
4. Add unit tests with mocked upstream responses.
