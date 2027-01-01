import express, { type Request, type Response } from 'express';
import fs from 'node:fs/promises';
import { detectProvider, getProvider } from '../providers/index.js';
import { resolveLocalPath } from '../providers/localProvider.js';
import * as store from '../db/memoryStore.js';
import type { Source } from '../types.js';

export const router = express.Router();

// POST /api/sources
// body shapes vary by provider:
//   google-drive: { folderId, refreshToken }   (from the Picker + OAuth flow)
//   onedrive:     { shareUrl }                 (a public "anyone" link)
//   mega:         { shareUrl }                 (a public mega.nz link)
//   anything else falls through to genericLink: { url }
router.post('/', async (req: Request, res: Response) => {
  try {
    const { url, folderId, shareUrl, refreshToken } = req.body as {
      url?: string;
      folderId?: string;
      shareUrl?: string;
      refreshToken?: string;
    };
    const detectFrom = url ?? shareUrl ?? folderId;
    const providerId = detectFrom ? detectProvider(detectFrom) : 'google-drive';

    // A single pasted link comes in as `url`. Google Drive's provider reads
    // `source.folderId`, so make sure that field is populated regardless of
    // which input field the link actually arrived in.
    const resolvedFolderId = providerId === 'google-drive' ? folderId ?? url : folderId;

    const source = store.addSource(providerId ?? 'generic', {
      url,
      folderId: resolvedFolderId,
      shareUrl,
      refreshToken,
    });
    const provider = getProvider(source.provider);

    const tracks = await provider.listFiles(source as Source & Record<string, unknown>);
    store.cacheTracks(source.id, tracks);

    let isFileSource = false;
    if (providerId === 'local' && detectFrom) {
      try {
        const stat = await fs.stat(resolveLocalPath(detectFrom));
        isFileSource = stat.isFile();
      } catch {
        isFileSource = false;
      }
    }

    res.json({
      sourceId: source.id,
      provider: providerId,
      trackCount: tracks.length,
      isFileSource,
    });
  } catch (err: unknown) {
    const error = err as Error & { code?: string; folderId?: string };
    if (error.code === 'NEEDS_AUTH') {
      return res.status(401).json({ error: error.message, code: 'NEEDS_AUTH', folderId: error.folderId });
    }
    res.status(400).json({ error: error.message });
  }
});

// GET /api/sources/:id/tracks
router.get('/:id/tracks', (req: Request, res: Response) => {
  try {
    const tracks = store.getTracks(req.params['id'] as string);
    res.json({ tracks });
  } catch (err: unknown) {
    res.status(404).json({ error: (err as Error).message });
  }
});

// POST /api/sources/:id/resync (and /scan alias) — re-list files (new songs added since last sync)
async function handleResync(req: Request, res: Response): Promise<void> {
  try {
    const source = store.getSource(req.params['id'] as string);
    const provider = getProvider(source.provider);
    const tracks = await provider.listFiles(source as Source & Record<string, unknown>);
    store.cacheTracks(source.id, tracks);
    res.json({ trackCount: tracks.length });
  } catch (err: unknown) {
    res.status(400).json({ error: (err as Error).message });
  }
}

router.post('/:id/resync', handleResync);
router.post('/:id/scan', handleResync);
