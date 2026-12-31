import express from 'express';
import { getProvider } from '../providers/index.js';
import * as store from '../db/memoryStore.js';
import { readChunk, writeChunk } from '../cache/audioChunkCache.js';

export const router = express.Router();

// GET /api/sources/:sourceId/stream/:trackId
// The browser's <audio> tag sends Range headers when the user scrubs the
// seek bar. We forward that Range to whichever provider owns the file and
// pipe the (possibly partial) response straight back, so seeking feels
// native no matter where the song actually lives.
router.get('/:sourceId/stream/:trackId', async (req, res) => {
  try {
    const source = store.getSource(req.params.sourceId);
    const track = store.findTrack(req.params.sourceId, req.params.trackId);
    const provider = getProvider(source.provider);

    const fileRef = { ...track, ...source }; // carries refreshToken / shareUrl / driveId as needed
    const range = req.headers.range || 'bytes=0-';
    const cacheKey = `${source.url || source.shareUrl || source.id}:${track.providerFileId}:${range}`;
    const cachedChunk = await readChunk(cacheKey);

    if (cachedChunk) {
      const rangeStart = /^bytes=(\d+)-/.exec(range)?.[1] || '0';
      const rangeEnd = Number(rangeStart) + cachedChunk.length - 1;
      res.status(206);
      res.set('Content-Type', track.mimeType || 'audio/mpeg');
      res.set('Content-Length', cachedChunk.length);
      res.set('Content-Range', `bytes ${rangeStart}-${rangeEnd}/${track.size || '*'}`);
      res.set('Accept-Ranges', 'bytes');
      res.set('Access-Control-Allow-Origin', '*');
      res.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, Content-Type');
      res.end(cachedChunk);
      return;
    }

    const result = await provider.streamFile(fileRef, req.headers.range);

    res.status(result.statusCode);
    res.set('Content-Type', result.contentType);
    res.set('Accept-Ranges', 'bytes');
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, Content-Type');
    if (result.contentLength) res.set('Content-Length', result.contentLength);
    Object.entries(result.headers || {}).forEach(([k, v]) => v && res.set(k, v));

    const shouldCache = result.statusCode === 206 && Number(result.contentLength) <= 1024 * 1024;
    if (shouldCache) {
      const chunks = [];
      result.stream.on('data', (chunk) => chunks.push(chunk));
      result.stream.on('end', () => writeChunk(cacheKey, Buffer.concat(chunks)));
    }
    result.stream.pipe(res);
    result.stream.on('error', (err) => {
      console.error('Stream error:', err.message);
      if (!res.headersSent) res.status(502).end();
    });
  } catch (err) {
    if (err.code === 'NEEDS_AUTH') {
      return res.status(401).json({ error: err.message, code: 'NEEDS_AUTH', folderId: err.folderId });
    }
    const upstreamStatus = err.code || err.response?.status;
    const upstreamBody = typeof err.response?.data === 'string' ? err.response.data : '';
    const googleBlocked = upstreamStatus === 403 && /automated queries|sorry/i.test(upstreamBody);
    console.error('Audio stream failed', {
      sourceId: req.params.sourceId,
      trackId: req.params.trackId,
      range: req.headers.range || null,
      status: upstreamStatus || null,
      message: err.message,
      providerMessage: err.response?.data?.error?.message || null,
    });
    const providerMessage = googleBlocked
      ? 'Google blocked this media download as automated traffic. Use the Google OAuth sign-in flow and verify the Drive API project quota, then retry.'
      : err.response?.data?.error?.message;
    res.status(upstreamStatus === 404 ? 404 : 502).json({
      error: providerMessage || err.message || 'Audio provider failed while opening the stream.',
      providerStatus: upstreamStatus || undefined,
    });
  }
});
