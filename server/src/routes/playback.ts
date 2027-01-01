import express, { type Request, type Response } from 'express';
import { ownifyStore } from '../db/ownifyStore.js';
import { requireAuth, requireDeviceAuth, type AuthenticatedRequest } from '../middleware/auth.js';
import { createPlaybackToken, hashToken, randomId, verifyPlaybackToken } from '../security/crypto.js';
import { buildIceServers } from '../realtime/iceConfig.js';
import { signalingHub } from '../realtime/signalingHub.js';
import { relayBridge } from '../realtime/relayBridge.js';
import { STREAM_CHUNK_SIZE } from '../providers/streamRange.js';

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

  const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim();
  const proto = forwardedProto || req.protocol || 'https';
  const host = String(req.headers['x-forwarded-host'] ?? req.get('host') ?? '').split(',')[0].trim();
  const publicOrigin = host ? `${proto}://${host}` : '';

  const ice = transport === 'webrtc' ? buildIceServers(userId) : undefined;
  const effectiveTransport =
    transport === 'webrtc' && !ice?.hasTurnRelay ? 'relay' : transport;
  const relStreamUrl =
    transport === 'http-range' && sourceRecord?.legacySourceId
      ? `/api/sources/${encodeURIComponent(sourceRecord.legacySourceId)}/stream/${encodeURIComponent(selected.externalFileId)}`
      : undefined;
  const relRelayUrl =
    transport === 'webrtc'
      ? `/api/playback/relay/${encodeURIComponent(session.id)}?token=${encodeURIComponent(playbackToken)}`
      : undefined;
  const streamUrl = relStreamUrl && publicOrigin ? `${publicOrigin}${relStreamUrl}` : relStreamUrl;
  const relayUrl = relRelayUrl && publicOrigin ? `${publicOrigin}${relRelayUrl}` : relRelayUrl;

  res.json({
    sessionId: session.id,
    playbackToken,
    expiresAt,
    transport: effectiveTransport,
    provider: selected.provider,
    sourceRefId: selected.id,
    externalFileId: selected.externalFileId,
    targetDeviceId: selected.sourceDeviceId,
    streamUrl,
    relayUrl,
    signalingUrl: transport === 'webrtc' ? '/ws/signaling' : undefined,
    iceServers: ice?.iceServers,
    hasTurnRelay: ice?.hasTurnRelay,
  });
});

// GET /api/playback/relay/:sessionId?token=<short-lived-playback-token>
// Ephemeral HTTP Range pass-through relay backed by an online Desktop Agent.
// Zero bytes are stored on server disk.
router.get('/relay/:sessionId', (req: Request, res: Response) => {
  const authHeader = req.headers.authorization;
  const bearer =
    typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : '';
  const token = bearer || (typeof req.query.token === 'string' ? req.query.token : '');
  const payload = verifyPlaybackToken(token);
  if (!payload) {
    res.status(401).json({ error: 'Invalid or expired playback token.' });
    return;
  }

  const session = ownifyStore.getPlaybackSession(String(req.params.sessionId));
  if (!session || session.id !== payload.sid || session.userId !== payload.sub) {
    res.status(403).json({ error: 'Playback session unauthorized or expired.' });
    return;
  }

  const targetDeviceId = session.targetDeviceId;
  const ref = ownifyStore.getSourceFileRef(session.userId, session.sourceRefId);
  if (!targetDeviceId || !ref || !signalingHub.isDeviceOnline(targetDeviceId)) {
    res.status(503).json({ error: 'Source desktop agent is currently offline.' });
    return;
  }

  // Parse requested byte range and bound chunk size to 1 MiB for fast seeking
  const rawRange = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
  let start = 0;
  let end = Math.min(STREAM_CHUNK_SIZE - 1, ref.size > 0 ? ref.size - 1 : STREAM_CHUNK_SIZE - 1);
  const suffixMatch = /^bytes=-(\d+)$/i.exec(rawRange);
  if (suffixMatch && ref.size > 0) {
    const suffixLen = Math.min(Number(suffixMatch[1]), STREAM_CHUNK_SIZE);
    start = Math.max(0, ref.size - suffixLen);
    end = ref.size - 1;
  } else {
    const match = /^bytes=(\d+)-(\d*)$/i.exec(rawRange);
    if (match) {
      start = Math.max(0, Number(match[1]));
      const reqEnd = match[2] ? Number(match[2]) : start + STREAM_CHUNK_SIZE - 1;
      end = Math.min(reqEnd, start + STREAM_CHUNK_SIZE - 1);
      if (ref.size > 0) end = Math.min(end, ref.size - 1);
    }
  }

  const requestId = randomId('rly');
  relayBridge.register({
    requestId,
    userId: session.userId,
    targetDeviceId,
    fileName: ref.fileName,
    fallbackMime: ref.mimeType,
    listenerReq: req,
    listenerRes: res,
  });

  const sent = signalingHub.sendToDevice(targetDeviceId, {
    type: 'relay_range_request',
    requestId,
    sessionId: session.id,
    fileId: ref.externalFileId,
    start,
    maxBytes: Math.max(1, end - start + 1),
  });
  if (!sent) {
    relayBridge.cancel(requestId);
    res.status(503).json({ error: 'Source desktop agent disconnected.' });
  }
});

// POST /api/playback/relay-upload/:requestId
// Called exclusively by the authorized Desktop Agent to stream requested bytes
// directly to the waiting listener HTTP response.
router.post('/relay-upload/:requestId', requireDeviceAuth, (req: AuthenticatedRequest, res: Response) => {
  relayBridge.handleAgentUpload(String(req.params.requestId), req.ownifyDevice!, req, res);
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
