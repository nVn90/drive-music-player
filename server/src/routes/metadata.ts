import express, { type Request, type Response } from 'express';
import * as mm from 'music-metadata';
import { getProvider } from '../providers/index.js';
import * as store from '../db/memoryStore.js';

export const router = express.Router();

// GET /api/sources/:sourceId/metadata/:trackId
// Fetches the first ~500KB of the audio file to extract ID3 tags and album art.
router.get('/:sourceId/metadata/:trackId', async (req: Request, res: Response) => {
  const { sourceId, trackId } = req.params;
  
  // Check if we already parsed this track
  const cached = store.getMetadata(trackId as string);
  if (cached) {
    return res.json({
      title: cached.title,
      artist: cached.artist,
      album: cached.album,
      genre: cached.genre,
      year: cached.year,
      codec: cached.codec,
      lossless: cached.lossless,
      sampleRate: cached.sampleRate,
      bitsPerSample: cached.bitsPerSample,
      bitrate: cached.bitrate,
      numberOfChannels: cached.numberOfChannels,
      hasArt: !!cached.picture
    });
  }

  try {
    const source = store.getSource(sourceId as string);
    const track = store.findTrack(sourceId as string, trackId as string);
    const provider = getProvider(source.provider);
    const fileRef = { ...track, ...source };

    // Ask for the first 500KB - usually enough for ID3 header + image
    const result = await provider.streamFile(fileRef, 'bytes=0-500000');
    
    // Parse the stream using music-metadata
    const { Readable } = await import('node:stream');
    const metadata = await mm.parseStream(result.stream as typeof Readable.prototype, {
      mimeType: track.mimeType,
      size: track.size,
    }, {
      duration: true,
      skipCovers: false,
    });

    const parsed = {
      title: metadata.common.title,
      artist: metadata.common.artist,
      album: metadata.common.album,
      genre: metadata.common.genre,
      year: metadata.common.year,
      codec: metadata.format.codec,
      lossless: metadata.format.lossless,
      sampleRate: metadata.format.sampleRate,
      bitsPerSample: metadata.format.bitsPerSample,
      bitrate: metadata.format.bitrate,
      numberOfChannels: metadata.format.numberOfChannels,
      picture: metadata.common.picture?.[0]
    };

    // Cache the result
    store.setMetadata(trackId as string, parsed);

    res.json({
      title: parsed.title,
      artist: parsed.artist,
      album: parsed.album,
      genre: parsed.genre,
      year: parsed.year,
      codec: parsed.codec,
      lossless: parsed.lossless,
      sampleRate: parsed.sampleRate,
      bitsPerSample: parsed.bitsPerSample,
      bitrate: parsed.bitrate,
      numberOfChannels: parsed.numberOfChannels,
      hasArt: !!parsed.picture
    });
  } catch (err: unknown) {
    console.error('Metadata extraction failed:', (err as Error).message);
    res.status(500).json({ error: 'Failed to extract metadata' });
  }
});

// GET /api/sources/:sourceId/art/:trackId
// Returns the raw image buffer for the album art, if present.
router.get('/:sourceId/art/:trackId', (req: Request, res: Response) => {
  const { trackId } = req.params;
  const cached = store.getMetadata(trackId as string);

  if (!cached || !cached.picture) {
    return res.status(404).send('No album art found');
  }

  res.set('Content-Type', cached.picture.format || 'image/jpeg');
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.send(Buffer.from(cached.picture.data));
});
