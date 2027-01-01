import express, { type Response } from 'express';
import { ownifyStore, type TrackIngestInput } from '../db/ownifyStore.js';
import {
  extractBearerToken,
  requireAuth,
  type AuthenticatedRequest,
} from '../middleware/auth.js';
import { createProviderAdapter, type AvailabilityStatus } from '../providers/contract.js';
import { signalingHub } from '../realtime/signalingHub.js';
import * as legacyStore from '../db/memoryStore.js';

export const libraryRouter = express.Router();
export const sourcesManageRouter = express.Router();

// ── Unified Library (/api/library/*) ─────────────────────────────────────────

// GET /api/library/tracks?q=&provider=&sourceId=&availability=&limit=50&offset=0
libraryRouter.get('/tracks', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const limit = Number(req.query.limit ?? 50);
  const offset = Number(req.query.offset ?? 0);
  const availabilityRaw = typeof req.query.availability === 'string' ? req.query.availability : undefined;
  const validAvailability: AvailabilityStatus[] = [
    'available',
    'remote',
    'unavailable',
    'syncing',
    'reconnecting',
  ];
  const availability =
    availabilityRaw && validAvailability.includes(availabilityRaw as AvailabilityStatus)
      ? (availabilityRaw as AvailabilityStatus)
      : undefined;

  const result = ownifyStore.listTracks(req.ownifyUser!.id, {
    query: typeof req.query.q === 'string' ? req.query.q : undefined,
    provider: typeof req.query.provider === 'string' ? req.query.provider : undefined,
    sourceId: typeof req.query.sourceId === 'string' ? req.query.sourceId : undefined,
    availability,
    limit: Number.isFinite(limit) ? limit : 50,
    offset: Number.isFinite(offset) ? offset : 0,
  });

  res.json(result);
});

// GET /api/library/search?q=
libraryRouter.get('/search', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const q = typeof req.query.q === 'string' ? req.query.q : '';
  const limit = Number(req.query.limit ?? 50);
  const offset = Number(req.query.offset ?? 0);
  const result = ownifyStore.listTracks(req.ownifyUser!.id, {
    query: q,
    limit: Number.isFinite(limit) ? limit : 50,
    offset: Number.isFinite(offset) ? offset : 0,
  });
  res.json(result);
});

// GET /api/library/tracks/:id
libraryRouter.get('/tracks/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const track = ownifyStore.getTrackView(req.ownifyUser!.id, String(req.params.id));
  if (!track) {
    res.status(404).json({ error: 'Track not found.' });
    return;
  }
  res.json({ track });
});

// POST /api/library/clear
// Removes all synced sources, tracks, and file references for the signed-in
// user so they can start over cleanly (never deletes original audio files).
libraryRouter.post('/clear', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { includeHistory = true, includeRevokedDevices = true } = (req.body ?? {}) as {
    includeHistory?: boolean;
    includeRevokedDevices?: boolean;
  };
  const result = ownifyStore.clearUserLibrary(req.ownifyUser!.id, {
    includeHistory: Boolean(includeHistory),
    includeRevokedDevices: Boolean(includeRevokedDevices),
  });
  res.json({ ok: true, ...result });
});

// ── Managed Sources (/api/library/sources/*) ─────────────────────────────────
// Separate prefix from legacy /api/sources so existing unauthenticated/legacy
// playback endpoints stay 100% backward-compatible.

// GET /api/library/sources
sourcesManageRouter.get('/', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const sources = ownifyStore.listSources(req.ownifyUser!.id).map((src) => {
    if (src.provider === 'remote-desktop' && src.deviceId) {
      return {
        ...src,
        availability: signalingHub.isDeviceOnline(src.deviceId) ? 'remote' : 'unavailable',
      };
    }
    return src;
  });
  const connections = ownifyStore.listConnections(req.ownifyUser!.id);
  res.json({ sources, connections });
});

// POST /api/library/sources
sourcesManageRouter.post('/', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  try {
    const { provider, label, connectionId, deviceId, rootRef, legacySourceId } = req.body as {
      provider?: string;
      label?: string;
      connectionId?: string;
      deviceId?: string;
      rootRef?: string;
      legacySourceId?: string;
    };
    if (!provider?.trim()) {
      res.status(400).json({ error: 'Provider is required.' });
      return;
    }
    if (deviceId) {
      const device = ownifyStore.getDevice(req.ownifyUser!.id, deviceId);
      if (!device || device.revokedAt) {
        res.status(404).json({ error: 'Referenced device not found or revoked.' });
        return;
      }
    }
    const source = ownifyStore.createSource(req.ownifyUser!.id, {
      provider: provider.trim(),
      label: label ?? provider.trim(),
      connectionId,
      deviceId,
      rootRef,
      legacySourceId,
    });
    res.status(201).json({ source });
  } catch (err: unknown) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// GET /api/library/sources/:id
sourcesManageRouter.get('/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const source = ownifyStore.getSource(req.ownifyUser!.id, String(req.params.id));
  if (!source) {
    res.status(404).json({ error: 'Source not found.' });
    return;
  }
  res.json({ source });
});

// POST /api/library/sources/:id/connect
sourcesManageRouter.post('/:id/connect', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const source = ownifyStore.setSourceAvailability(
    req.ownifyUser!.id,
    String(req.params.id),
    'reconnecting'
  );
  if (!source) {
    res.status(404).json({ error: 'Source not found.' });
    return;
  }
  const availability: AvailabilityStatus =
    source.provider === 'remote-desktop'
      ? source.deviceId && signalingHub.isDeviceOnline(source.deviceId)
        ? 'remote'
        : 'unavailable'
      : 'available';
  const updated = ownifyStore.setSourceAvailability(req.ownifyUser!.id, source.id, availability);
  res.json({ source: updated });
});

// POST /api/library/sources/:id/disconnect
sourcesManageRouter.post('/:id/disconnect', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const ok = ownifyStore.disconnectSource(req.ownifyUser!.id, String(req.params.id));
  if (!ok) {
    res.status(404).json({ error: 'Source not found.' });
    return;
  }
  res.json({ ok: true });
});

// POST /api/library/sources/:id/scan
// Accepts either:
//  - Authenticated user session token (`Authorization: Bearer ...`)
//  - Owning Desktop Agent token (`X-Ownify-Device-Token: ...`)
sourcesManageRouter.post('/:id/scan', async (req: AuthenticatedRequest, res: Response) => {
  let userId: string | null = null;
  let deviceIdFromToken: string | undefined;

  const bearer = extractBearerToken(req);
  if (bearer) {
    const auth = ownifyStore.authenticateSessionToken(bearer);
    if (auth) userId = auth.user.id;
  }

  const deviceHeader = req.headers['x-ownify-device-token'];
  if (!userId && typeof deviceHeader === 'string' && deviceHeader.trim()) {
    const device = ownifyStore.authenticateDeviceToken(deviceHeader.trim());
    if (device) {
      userId = device.userId;
      deviceIdFromToken = device.id;
    }
  }

  if (!userId) {
    res.status(401).json({ error: 'Authentication required. Please sign in to Ownify.' });
    return;
  }

  const source = ownifyStore.getSource(userId, String(req.params.id));
  if (!source) {
    res.status(404).json({ error: 'Source not found.' });
    return;
  }
  if (deviceIdFromToken && source.deviceId !== deviceIdFromToken) {
    res.status(403).json({ error: 'Device token is not authorized to scan this source.' });
    return;
  }

  try {
    ownifyStore.setSourceAvailability(userId, source.id, 'syncing');

    const body = req.body as {
      tracks?: TrackIngestInput[];
      markMissingUnavailable?: boolean;
    };

    let ingestTracks: TrackIngestInput[] = [];
    if (Array.isArray(body?.tracks)) {
      ingestTracks = body.tracks.filter(
        (t) => t && typeof t.externalFileId === 'string' && typeof t.name === 'string'
      );
    } else if (source.legacySourceId) {
      const legacy = legacyStore.getSource(source.legacySourceId);
      const decryptedToken = source.connectionId
        ? ownifyStore.getDecryptedCredential(userId, source.connectionId)
        : undefined;
      const adapter = createProviderAdapter(
        {
          ...legacy,
          refreshToken: decryptedToken ?? legacy.refreshToken,
        },
        { hasValidCredential: Boolean(decryptedToken || legacy.refreshToken) }
      );
      const files = await adapter.listFiles();
      ingestTracks = files.map((f) => ({
        externalFileId: f.externalFileId,
        name: f.name,
        size: f.size,
        mimeType: f.mimeType,
        folderPath: f.folderPath,
        resourceKey: f.resourceKey,
      }));
    }

    const result = ownifyStore.upsertSourceTracks(userId, source.id, ingestTracks, {
      markMissingUnavailable: Boolean(body?.markMissingUnavailable),
    });

    res.json({
      sourceId: source.id,
      added: result.added,
      updated: result.updated,
      linkedDuplicates: result.linkedDuplicates,
      trackCount: ownifyStore.getSource(userId, source.id)?.trackCount ?? 0,
    });
  } catch (err: unknown) {
    ownifyStore.setSourceAvailability(userId, source.id, 'unavailable');
    res.status(400).json({ error: (err as Error).message });
  }
});
