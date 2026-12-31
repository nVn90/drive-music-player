import path from 'node:path';

export const AUDIO_EXTENSION_MIMES: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.wave': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.spx': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.m4b': 'audio/mp4',
  '.m4p': 'audio/mp4',
  '.m4r': 'audio/mp4',
  '.aac': 'audio/aac',
  '.adts': 'audio/aac',
  '.webm': 'audio/webm',
  '.wma': 'audio/x-ms-wma',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
  '.aifc': 'audio/aiff',
  '.alac': 'audio/mp4',
  '.amr': 'audio/amr',
  '.3gp': 'audio/3gpp',
  '.3g2': 'audio/3gpp2',
  '.caf': 'audio/x-caf',
  '.wv': 'audio/wavpack',
  '.ape': 'audio/ape',
  '.mpc': 'audio/x-musepack',
  '.dsf': 'audio/dsd',
  '.dff': 'audio/dsd',
  '.ac3': 'audio/ac3',
  '.eac3': 'audio/eac3',
  '.dts': 'audio/vnd.dts',
  '.tta': 'audio/tta',
  '.tak': 'audio/tak',
  '.shn': 'audio/shorten',
  '.ra': 'audio/x-realaudio',
  '.ram': 'audio/x-pn-realaudio',
  '.au': 'audio/basic',
  '.snd': 'audio/basic',
  '.voc': 'audio/x-voc',
  '.mka': 'audio/x-matroska',
  '.mp2': 'audio/mpeg',
  '.mp1': 'audio/mpeg',
  '.ofr': 'audio/x-ofr',
  '.ofs': 'audio/x-ofs',
  '.mlp': 'audio/mlp',
  '.thd': 'audio/truehd',
  '.oma': 'audio/x-oma',
  '.aa3': 'audio/x-oma',
  '.ac4': 'audio/ac4',
  '.awb': 'audio/amr-wb',
};

export function mimeTypeForAudioExtension(fileName?: string): string | null {
  if (!fileName) return null;
  const ext = path.extname(fileName).toLowerCase();
  return AUDIO_EXTENSION_MIMES[ext] ?? null;
}

export function normalizeAudioMime(fileName?: string, rawMime?: string): string {
  const byExt = mimeTypeForAudioExtension(fileName);
  if (byExt) return byExt;

  const normalized = (rawMime ?? '').trim().toLowerCase();
  if (normalized === 'audio/x-wav' || normalized === 'audio/wave' || normalized === 'audio/vnd.wave') {
    return 'audio/wav';
  }
  if (normalized === 'application/ogg') return 'audio/ogg';
  if (normalized === 'application/x-flac') return 'audio/flac';
  if (normalized.startsWith('audio/')) return normalized;

  return 'audio/mpeg';
}

export function isSupportedAudioFile(fileName?: string, rawMime?: string): boolean {
  if (mimeTypeForAudioExtension(fileName)) return true;
  const normalized = (rawMime ?? '').trim().toLowerCase();
  if (!normalized) return false;
  if (normalized === 'audio/x-mpegurl' || normalized === 'audio/mpegurl') return false;
  return (
    normalized.startsWith('audio/') ||
    normalized === 'application/ogg' ||
    normalized === 'application/x-flac'
  );
}
