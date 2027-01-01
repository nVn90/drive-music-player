import express, { type Response } from 'express';
import { ownifyStore, type UserPreferences } from '../db/ownifyStore.js';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.js';

export const router = express.Router();

// GET /api/sync?since=<revision>
router.get('/', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const since = Math.max(0, Number(req.query.since ?? 0) || 0);
  res.json(ownifyStore.pullSync(req.ownifyUser!.id, since));
});

// POST /api/sync
// Incremental push with last-write-wins conflict handling per record timestamp.
// Audio files are never accepted here — only metadata, playlists, favourites,
// history, and preferences.
router.post('/', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.ownifyUser!.id;
  const body = (req.body ?? {}) as {
    since?: number;
    playlists?: Array<{
      id?: string;
      name: string;
      trackIds?: string[];
      updatedAt?: number;
      deleted?: boolean;
    }>;
    favourites?: Array<{
      trackId: string;
      liked: boolean;
      updatedAt?: number;
    }>;
    history?: Array<{
      trackId: string;
      sourceRefId?: string;
      deviceId?: string;
      positionSeconds?: number;
    }>;
    preferences?: UserPreferences;
  };

  let applied = 0;
  let conflictsSkipped = 0;

  if (Array.isArray(body.playlists)) {
    for (const pl of body.playlists) {
      if (!pl || typeof pl.name !== 'string') continue;
      if (pl.deleted && pl.id) {
        if (ownifyStore.deletePlaylist(userId, pl.id, pl.updatedAt)) applied += 1;
        else conflictsSkipped += 1;
        continue;
      }
      try {
        const resPl = ownifyStore.upsertPlaylist(userId, {
          id: pl.id,
          name: pl.name,
          trackIds: Array.isArray(pl.trackIds) ? pl.trackIds : [],
          updatedAt: pl.updatedAt,
        });
        if (resPl.applied) applied += 1;
        else conflictsSkipped += 1;
      } catch {
        conflictsSkipped += 1;
      }
    }
  }

  if (Array.isArray(body.favourites)) {
    for (const fav of body.favourites) {
      if (!fav || typeof fav.trackId !== 'string') continue;
      const resFav = ownifyStore.setFavourite(
        userId,
        fav.trackId,
        Boolean(fav.liked),
        fav.updatedAt
      );
      if (resFav.applied) applied += 1;
      else conflictsSkipped += 1;
    }
  }

  if (Array.isArray(body.history)) {
    for (const entry of body.history.slice(0, 20)) {
      if (!entry || typeof entry.trackId !== 'string') continue;
      ownifyStore.recordPlaybackHistory(userId, entry);
      applied += 1;
    }
  }

  if (body.preferences && typeof body.preferences === 'object') {
    ownifyStore.updatePreferences(userId, body.preferences);
    applied += 1;
  }

  const since = Math.max(0, Number(body.since ?? 0) || 0);
  res.json({
    applied,
    conflictsSkipped,
    ...ownifyStore.pullSync(userId, since),
  });
});
