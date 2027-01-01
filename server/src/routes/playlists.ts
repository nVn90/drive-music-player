import express, { type Response } from 'express';
import { ownifyStore } from '../db/ownifyStore.js';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.js';

export const playlistsRouter = express.Router();
export const favouritesRouter = express.Router();

// GET /api/playlists
playlistsRouter.get('/', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  res.json({ playlists: ownifyStore.listPlaylists(req.ownifyUser!.id) });
});

// POST /api/playlists
playlistsRouter.post('/', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { id, name, trackIds, updatedAt } = (req.body ?? {}) as {
    id?: string;
    name?: string;
    trackIds?: string[];
    updatedAt?: number;
  };
  if (!name?.trim()) {
    res.status(400).json({ error: 'Playlist name is required.' });
    return;
  }
  try {
    const result = ownifyStore.upsertPlaylist(req.ownifyUser!.id, {
      id,
      name,
      trackIds: Array.isArray(trackIds) ? trackIds : [],
      updatedAt,
    });
    res.status(201).json(result);
  } catch (err: unknown) {
    res.status(403).json({ error: (err as Error).message });
  }
});

// GET /api/playlists/:id
playlistsRouter.get('/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const playlist = ownifyStore.getPlaylist(req.ownifyUser!.id, String(req.params.id));
  if (!playlist) {
    res.status(404).json({ error: 'Playlist not found.' });
    return;
  }
  res.json({ playlist });
});

// PATCH /api/playlists/:id (and PUT)
function handleUpdatePlaylist(req: AuthenticatedRequest, res: Response): void {
  const { name, trackIds, updatedAt } = (req.body ?? {}) as {
    name?: string;
    trackIds?: string[];
    updatedAt?: number;
  };
  const existing = ownifyStore.getPlaylist(req.ownifyUser!.id, String(req.params.id));
  if (!existing) {
    res.status(404).json({ error: 'Playlist not found.' });
    return;
  }
  const result = ownifyStore.upsertPlaylist(req.ownifyUser!.id, {
    id: existing.id,
    name: name ?? existing.name,
    trackIds: Array.isArray(trackIds) ? trackIds : existing.trackIds,
    updatedAt,
  });
  res.json(result);
}

playlistsRouter.patch('/:id', requireAuth, handleUpdatePlaylist);
playlistsRouter.put('/:id', requireAuth, handleUpdatePlaylist);

// DELETE /api/playlists/:id
playlistsRouter.delete('/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const ok = ownifyStore.deletePlaylist(req.ownifyUser!.id, String(req.params.id));
  if (!ok) {
    res.status(404).json({ error: 'Playlist not found.' });
    return;
  }
  res.json({ ok: true });
});

// ── Favourites (/api/favourites) ─────────────────────────────────────────────

favouritesRouter.get('/', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  res.json({ favourites: ownifyStore.listFavourites(req.ownifyUser!.id) });
});

favouritesRouter.post('/', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { trackId, liked = true, updatedAt } = (req.body ?? {}) as {
    trackId?: string;
    liked?: boolean;
    updatedAt?: number;
  };
  if (!trackId?.trim()) {
    res.status(400).json({ error: 'trackId is required.' });
    return;
  }
  const result = ownifyStore.setFavourite(
    req.ownifyUser!.id,
    trackId.trim(),
    Boolean(liked),
    updatedAt
  );
  res.json(result);
});
