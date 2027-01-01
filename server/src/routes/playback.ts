import express, { type Response } from 'express';
import { ownifyStore } from '../db/ownifyStore.js';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.js';
import { createPlaybackToken, hashToken } from '../security/crypto.js';
import { buildIceServers } from '../realtime/iceConfig.js';
import { signalingHub } from '../realtime/signalingHub.js';

export const router = express.Router();

const PLAYBACK_SESSION_TTL_MS = 15 * 60 * 1000; // 15 minutes

// POST /api/playback/:trackId/resolve
// Resolves the best playable source reference for a unified track, creates a
// short-lived playback authorization session, and returns transport metadata
// (direct local, HTTP Range stream, or WebRTC signaling + ICE config).
router.post('/:trackId/resolve', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.ownifyUser!.id;
  const trackId = String(req.params.trackId);
  const track = ownifyStore.getTrackView(userId, trackId);
  if (!track) {
    res.status(404).json({ error: 'Track not found.' });
    return;
  }

  const { preferredSourceRefId, deviceId } = (req.body ?? {}) as {
    preferredSourceRefId?: string;
    deviceId?: string;
  };

  // Pick preferred ref if valid, otherwise rank: available -> remote (online) -> first ref
  const candidates = track.sources;
  if (candidates.length === 0) {
    res.status(404).json({ error: 'No playable sources attached to this track.' });
    return;
  }

  const selected =
    (preferredSourceRefId && candidates.find((s) => s.id === preferredSourceRefId)) ||
    candidates.find((s) => s.availability === 'available') ||
    candidates.find(
      (s) =>
        s.provider === 'remote-desktop' &&
        s.sourceDeviceId &&
        signalingHub.isDeviceOnline(s.sourceDeviceId)
    ) ||
    candidates.find((s) => s.availability === 'remote') ||
    candidates[0];

  const sourceRecord = ownifyStore.getSource(userId, selected.sourceId);
  const isRemoteDesktop = selected.provider === 'remote-desktop';
  const isLocalBrowser = selected.provider === 'local-browser';

  if (isRemoteDesktop) {
    const targetOnline =
      selected.sourceDeviceId && signalingHub.isDeviceOnline(selected.sourceDeviceId);
    if (!targetOnline) {
      res.status(503).json({
        error: 'The source computer for this track is currently offline.',
        availability: 'unavailable',
        deviceId: selected.sourceDeviceId,
      });
      return;
    }
  }

  const transport = isLocalBrowser
    ? 'local-direct'
    : isRemoteDesktop
      ? 'webrtc'
      : 'http-range';

  const expiresAt = Date.now() + PLAYBACK_SESSION_TTL_MS;
  const placeholderTokenHash = hashToken(`${userId}:${trackId}:${expiresAt}`);
  const session = ownifyStore.createPlaybackSession({
    userId,
    trackId,
    sourceRefId: selected.id,
    provider: selected.provider,
    targetDeviceId: selected.sourceDeviceId,
    transport,
    tokenHash: placeholderTokenHash,
    ttlMs: PLAYBACK_SESSION_TTL_MS,
  });

  const playbackToken = createPlaybackToken({
    sub: userId,
    sid: session.id,
    tid: trackId,
    rid: selected.id,
    did: selected.sourceDeviceId,
    exp: expiresAt,
  });
  session.tokenHash = hashToken(playbackToken);

  ownifyStore.recordPlaybackHistory(userId, {
    trackId,
    sourceRefId: selected.id,
    deviceId,
  });

  const ice = transport === 'webrtc' ? buildIceServers(userId) : undefined;
  const streamUrl =
    transport === 'http-range' && sourceRecord?.legacySourceId
      ? `/api/sources/${encodeURIComponent(sourceRecord.legacySourceId)}/stream/${encodeURIComponent(selected.externalFileId)}`
      : undefined;

  res.json({
    sessionId: session.id,
    playbackToken,
    expiresAt,
    transport,
    provider: selected.provider,
    sourceRefId: selected.id,
    externalFileId: selected.externalFileId,
    targetDeviceId: selected.sourceDeviceId,
    streamUrl,
    signalingUrl: transport === 'webrtc' ? '/ws/signaling' : undefined,
    iceServers: ice?.iceServers,
    hasTurnRelay: ice?.hasTurnRelay,
  });
});

// GET /api/playback/sessions/:sessionId
router.get('/sessions/:sessionId', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const session = ownifyStore.getPlaybackSession(String(req.params.sessionId));
  if (!session) {
    res.status(404).json({ error: 'Playback session not found or expired.' });
    return;
  }
  if (session.userId !== req.ownifyUser!.id) {
    res.status(403).json({ error: 'Forbidden.' });
    return;
  }
  res.json({
    session: {
      id: session.id,
      trackId: session.trackId,
      sourceRefId: session.sourceRefId,
      provider: session.provider,
      transport: session.transport,
      targetDeviceId: session.targetDeviceId,
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
    },
  });
});

// DELETE /api/playback/sessions/:sessionId
router.delete('/sessions/:sessionId', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const ok = ownifyStore.revokePlaybackSession(
    req.ownifyUser!.id,
    String(req.params.sessionId)
  );
  if (!ok) {
    res.status(404).json({ error: 'Playback session not found.' });
    return;
  }
  res.json({ ok: true });
});
