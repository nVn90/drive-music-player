import { getProvider } from './index.js';
import type { Source, Track } from '../types.js';

// ── Unified Ownify MusicSource Abstraction ───────────────────────────────────
// Decouples library discovery, metadata lookup, availability reporting, and
// playback resolution from provider-specific implementations.

export type AvailabilityStatus =
  | 'available'
  | 'remote'
  | 'unavailable'
  | 'syncing'
  | 'reconnecting';

export interface MusicFile {
  externalFileId: string;
  name: string;
  size: number;
  mimeType: string;
  folderPath?: string;
  resourceKey?: string;
  lastModified?: number;
}

export interface MusicMetadata {
  title?: string;
  artist?: string;
  album?: string;
  duration?: number;
  format?: string;
  codec?: string;
  lossless?: boolean;
  sampleRate?: number;
  bitsPerSample?: number;
  bitrate?: number;
  hasArt?: boolean;
}

export interface PlaybackSource {
  transport: 'local-direct' | 'http-range' | 'webrtc';
  provider: string;
  url?: string;
  deviceId?: string;
  expiresAt?: number;
}

export interface MusicSourceAdapter {
  readonly id: string;
  readonly providerId: string;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  listFiles(): Promise<MusicFile[]>;
  getMetadata(fileId: string): Promise<MusicMetadata>;
  getPlaybackSource(fileId: string): Promise<PlaybackSource>;
  getAvailability(): Promise<AvailabilityStatus>;
}

function trackToMusicFile(track: Track): MusicFile {
  return {
    externalFileId: track.providerFileId,
    name: track.name,
    size: track.size,
    mimeType: track.mimeType,
    folderPath: track.folderPath,
    resourceKey: track.resourceKey,
  };
}

/**
 * Wraps any existing server Provider (`google-drive`, `onedrive`, `mega`,
 * `local`, `generic`) in the unified MusicSourceAdapter contract without
 * duplicating provider-specific I/O logic.
 */
export function createProviderAdapter(
  source: Source,
  options?: {
    hasValidCredential?: boolean;
    streamBasePath?: string;
  }
): MusicSourceAdapter {
  const impl = getProvider(source.provider);
  const streamBase = options?.streamBasePath ?? `/api/sources/${source.id}/stream`;

  return {
    id: source.id,
    providerId: source.provider,

    async connect(): Promise<void> {
      // Provider connectivity is verified lazily during listFiles / getAvailability.
    },

    async disconnect(): Promise<void> {
      // No persistent server sockets held by stateless HTTP providers.
    },

    async listFiles(): Promise<MusicFile[]> {
      const tracks = await impl.listFiles(source as Source & Record<string, unknown>);
      return tracks.map(trackToMusicFile);
    },

    async getMetadata(fileId: string): Promise<MusicMetadata> {
      return { format: fileId.includes('.') ? fileId.split('.').pop()?.toLowerCase() : undefined };
    },

    async getPlaybackSource(fileId: string): Promise<PlaybackSource> {
      return {
        transport: 'http-range',
        provider: source.provider,
        url: `${streamBase}/${encodeURIComponent(fileId)}`,
      };
    },

    async getAvailability(): Promise<AvailabilityStatus> {
      if (source.provider === 'google-drive' && source.folderId === 'drive://all') {
        return options?.hasValidCredential || source.refreshToken ? 'available' : 'unavailable';
      }
      return 'available';
    },
  };
}

/**
 * Adapter representing an optional Ownify Desktop Agent source.
 * Reports exact presence (`remote` when online, `unavailable` when offline)
 * and resolves playback to WebRTC signaling instead of fake HTTP URLs.
 */
export function createRemoteDesktopAdapter(input: {
  id: string;
  deviceId: string;
  isDeviceOnline: () => boolean;
}): MusicSourceAdapter {
  return {
    id: input.id,
    providerId: 'remote-desktop',
    async connect(): Promise<void> {
      // Desktop agent establishes outbound WSS connection to /ws/device.
    },
    async disconnect(): Promise<void> {
      // Disconnect handled via device revocation or socket close.
    },
    async listFiles(): Promise<MusicFile[]> {
      // Files are pushed/synced by the Desktop Agent index; control plane never crawls OS disks.
      return [];
    },
    async getMetadata(): Promise<MusicMetadata> {
      return {};
    },
    async getPlaybackSource(): Promise<PlaybackSource> {
      return {
        transport: 'webrtc',
        provider: 'remote-desktop',
        deviceId: input.deviceId,
      };
    },
    async getAvailability(): Promise<AvailabilityStatus> {
      return input.isDeviceOnline() ? 'remote' : 'unavailable';
    },
  };
}
