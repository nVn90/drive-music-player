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
  artUrl?: string;
}

export interface PlaybackSource {
  transport: 'local-direct' | 'http-range' | 'webrtc';
  provider: string;
  url?: string;
  deviceId?: string;
  signalingUrl?: string;
  playbackToken?: string;
  expiresAt?: number;
}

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

export function availabilityLabel(status: AvailabilityStatus): string {
  switch (status) {
    case 'available':
      return 'Available';
    case 'remote':
      return 'Remote';
    case 'syncing':
      return 'Syncing';
    case 'reconnecting':
      return 'Reconnecting';
    case 'unavailable':
    default:
      return 'Unavailable';
  }
}
