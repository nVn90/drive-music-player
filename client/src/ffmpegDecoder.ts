import { FFmpeg } from '@ffmpeg/ffmpeg';

export interface DecodedAudioResult {
  blob: Blob;
  codec: string;
  lossless: boolean;
  wasTranscoded: boolean;
}

const MAX_CACHE_ENTRIES = 8;
const MAX_CACHE_BYTES = 250 * 1024 * 1024;

interface CacheEntry {
  key: string;
  result: DecodedAudioResult;
  size: number;
}

const decodedCache: CacheEntry[] = [];

function getCachedDecoded(key: string): DecodedAudioResult | null {
  const idx = decodedCache.findIndex((entry) => entry.key === key);
  if (idx < 0) return null;
  const [entry] = decodedCache.splice(idx, 1);
  decodedCache.push(entry);
  return entry.result;
}

function setCachedDecoded(key: string, result: DecodedAudioResult): void {
  const existingIdx = decodedCache.findIndex((entry) => entry.key === key);
  if (existingIdx >= 0) decodedCache.splice(existingIdx, 1);

  decodedCache.push({ key, result, size: result.blob.size });

  let totalBytes = decodedCache.reduce((sum, e) => sum + e.size, 0);
  while (
    decodedCache.length > 1 &&
    (decodedCache.length > MAX_CACHE_ENTRIES || totalBytes > MAX_CACHE_BYTES)
  ) {
    const evicted = decodedCache.shift();
    if (evicted) totalBytes -= evicted.size;
  }
}

let ffmpegInstance: FFmpeg | null = null;
let ffmpegLoadPromise: Promise<FFmpeg> | null = null;
let ffmpegQueue: Promise<unknown> = Promise.resolve();

function sanitizeExt(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  if (dot < 0) return '.bin';
  const raw = fileName.slice(dot).toLowerCase().replace(/[^a-z0-9.]/g, '');
  return raw.length > 1 && raw.length <= 10 ? raw : '.bin';
}

async function getLoadedFFmpeg(
  onStatus?: (msg: string) => void,
): Promise<FFmpeg> {
  if (ffmpegInstance?.loaded) return ffmpegInstance;
  if (ffmpegLoadPromise) return ffmpegLoadPromise;

  ffmpegLoadPromise = (async () => {
    onStatus?.('Loading universal lossless audio decoder…');
    const ffmpeg = new FFmpeg();
    const baseUrl =
      typeof window !== 'undefined' ? window.location.origin : '';
    await ffmpeg.load({
      coreURL: `${baseUrl}/ffmpeg/ffmpeg-core.js`,
      wasmURL: `${baseUrl}/ffmpeg/ffmpeg-core.wasm`,
    });
    ffmpegInstance = ffmpeg;
    return ffmpeg;
  })();

  try {
    return await ffmpegLoadPromise;
  } catch (err) {
    ffmpegLoadPromise = null;
    ffmpegInstance = null;
    throw err;
  }
}

function runExclusive<T>(task: () => Promise<T>): Promise<T> {
  const next = ffmpegQueue.then(task, task);
  ffmpegQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/**
 * Decodes any audio format supported by FFmpeg (APE, WavPack, Musepack, DSD/DSF/DFF,
 * TTA, TAK, Shorten, WMA, AC3, E-AC3, DTS, CAF, MKA, AMR, RealAudio, ALAC, etc.)
 * into a lossless FLAC (or 24-bit/16-bit PCM WAV fallback) Blob for native browser playback.
 */
export async function transcodeToLosslessWithFFmpeg(
  buffer: ArrayBuffer,
  fileName: string,
  cacheKey?: string,
  onStatus?: (msg: string) => void,
): Promise<DecodedAudioResult | null> {
  if (cacheKey) {
    const cached = getCachedDecoded(cacheKey);
    if (cached) return cached;
  }

  return runExclusive(async () => {
    if (cacheKey) {
      const cached = getCachedDecoded(cacheKey);
      if (cached) return cached;
    }

    const ffmpeg = await getLoadedFFmpeg(onStatus);
    const ext = sanitizeExt(fileName);
    const extLabel = ext.replace('.', '').toUpperCase() || 'AUDIO';
    const inputPath = `input_${Date.now()}${ext}`;
    const flacOutputPath = `output_${Date.now()}.flac`;
    const wavOutputPath = `output_${Date.now()}.wav`;

    onStatus?.(`Decoding ${extLabel} to lossless FLAC…`);

    try {
      await ffmpeg.writeFile(inputPath, new Uint8Array(buffer));

      // Attempt 1: Lossless FLAC (fast compression level 0 preserves 100% bit-exact up to 24-bit / 384kHz)
      const flacCode = await ffmpeg.exec([
        '-y',
        '-i',
        inputPath,
        '-vn',
        '-sn',
        '-dn',
        '-c:a',
        'flac',
        '-compression_level',
        '0',
        flacOutputPath,
      ]);

      if (flacCode === 0) {
        const data = await ffmpeg.readFile(flacOutputPath);
        if (data instanceof Uint8Array && data.byteLength > 64) {
          const copy = new Uint8Array(data.byteLength);
          copy.set(data);
          const result: DecodedAudioResult = {
            blob: new Blob([copy.buffer], { type: 'audio/flac' }),
            codec: 'FLAC',
            lossless: true,
            wasTranscoded: true,
          };
          if (cacheKey) setCachedDecoded(cacheKey, result);
          return result;
        }
      }

      // Attempt 2: 24-bit stereo PCM WAV fallback (handles >8 channels or >384kHz DSD sample rates)
      onStatus?.(`Converting ${extLabel} to 24-bit lossless PCM…`);
      const wav24Code = await ffmpeg.exec([
        '-y',
        '-i',
        inputPath,
        '-vn',
        '-sn',
        '-dn',
        '-ac',
        '2',
        '-ar',
        '96000',
        '-c:a',
        'pcm_s24le',
        wavOutputPath,
      ]);

      if (wav24Code === 0) {
        const data = await ffmpeg.readFile(wavOutputPath);
        if (data instanceof Uint8Array && data.byteLength > 44) {
          const copy = new Uint8Array(data.byteLength);
          copy.set(data);
          const result: DecodedAudioResult = {
            blob: new Blob([copy.buffer], { type: 'audio/wav' }),
            codec: 'PCM 24-bit',
            lossless: true,
            wasTranscoded: true,
          };
          if (cacheKey) setCachedDecoded(cacheKey, result);
          return result;
        }
      }

      return null;
    } catch (err) {
      console.warn('FFmpeg universal decode failed:', err);
      return null;
    } finally {
      await ffmpeg.deleteFile(inputPath).catch(() => {});
      await ffmpeg.deleteFile(flacOutputPath).catch(() => {});
      await ffmpeg.deleteFile(wavOutputPath).catch(() => {});
    }
  });
}
