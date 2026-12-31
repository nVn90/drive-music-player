import express from 'express';
import { detectProvider, getProvider } from '../providers/index.js';
import * as store from '../db/memoryStore.js';

export const router = express.Router();

// POST /api/sources
// body shapes vary by provider:
//   google-drive: { folderId, refreshToken }   (from the Picker + OAuth flow)
//   onedrive:     { shareUrl }                 (a public "anyone" link)
//   mega:         { shareUrl }                 (a public mega.nz link)
//   anything else falls through to genericLink: { url }
router.post('/', async (req, res) => {
  try {
    const { url, folderId, shareUrl, refreshToken } = req.body;
    const detectFrom = url || shareUrl || folderId;
    const providerId = detectFrom ? detectProvider(detectFrom) : 'google-drive';

    // A single pasted link comes in as `url`. Google Drive's provider reads
    // `source.folderId`, so make sure that field is populated regardless of
    // which input field the link actually arrived in.
    const resolvedFolderId = providerId === 'google-drive' ? folderId || url : folderId;

    const source = store.addSource(providerId, { url, folderId: resolvedFolderId, shareUrl, refreshToken });
    const provider = getProvider(providerId);

    const tracks = await provider.listFiles(source);
    store.cacheTracks(source.id, tracks);

    res.json({ sourceId: source.id, provider: providerId, trackCount: tracks.length });
  } catch (err) {
    if (err.code === 'NEEDS_AUTH') {
      // Public-access attempt failed — the client should now run the
      // Google OAuth/Picker flow and re-POST this same folder with a
      // refreshToken attached.
      return res.status(401).json({ error: err.message, code: 'NEEDS_AUTH', folderId: err.folderId });
    }
    res.status(400).json({ error: err.message });
  }
});

// GET /api/sources/:id/tracks
router.get('/:id/tracks', (req, res) => {
  try {
    const tracks = store.getTracks(req.params.id);
    res.json({ tracks });
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

// POST /api/sources/:id/resync — re-list files (new songs added since last sync)
router.post('/:id/resync', async (req, res) => {
  try {
    const source = store.getSource(req.params.id);
    const provider = getProvider(source.provider);
    const tracks = await provider.listFiles(source);
    store.cacheTracks(source.id, tracks);
    res.json({ trackCount: tracks.length });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});