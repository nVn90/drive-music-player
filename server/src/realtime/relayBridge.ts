import type { Request, Response } from 'express';
import type { Device } from '../db/ownifyStore.js';
import { normalizeAudioMime } from '../providers/audioFormats.js';

interface PendingRelay {
  requestId: string;
  userId: string;
  targetDeviceId: string;
  fileName: string;
  fallbackMime: string;
  listenerRes: Response;
  timer: NodeJS.Timeout;
  claimed: boolean;
}

const RELAY_TIMEOUT_MS = 25_000;

/**
 * Ephemeral in-memory HTTP pass-through bridge between a listener's <audio>
 * request and an online Ownify Desktop Agent upload.
 *
 * Zero audio bytes are buffered to disk — the agent's HTTP upload body is
 * piped directly onto the listener's HTTP response stream with backpressure.
 */
class RelayBridge {
  private readonly pending = new Map<string, PendingRelay>();

  register(input: {
    requestId: string;
    userId: string;
    targetDeviceId: string;
    fileName: string;
    fallbackMime: string;
    listenerReq: Request;
    listenerRes: Response;
  }): void {
    const timer = setTimeout(() => {
      const entry = this.pending.get(input.requestId);
      if (!entry) return;
      this.pending.delete(input.requestId);
      if (!entry.listenerRes.headersSent) {
        entry.listenerRes.status(504).json({
          error: 'Timed out waiting for the source desktop agent to send audio bytes.',
        });
      } else {
        entry.listenerRes.end();
      }
    }, RELAY_TIMEOUT_MS);
    timer.unref();

    const entry: PendingRelay = {
      requestId: input.requestId,
      userId: input.userId,
      targetDeviceId: input.targetDeviceId,
      fileName: input.fileName,
      fallbackMime: input.fallbackMime,
      listenerRes: input.listenerRes,
      timer,
      claimed: false,
    };

    this.pending.set(input.requestId, entry);

    const cleanup = () => {
      if (this.pending.has(input.requestId)) {
        clearTimeout(timer);
        this.pending.delete(input.requestId);
      }
    };
    input.listenerReq.once('close', () => {
      if (!input.listenerRes.writableEnded) cleanup();
    });
    input.listenerRes.once('close', cleanup);
  }

  cancel(requestId: string): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(requestId);
  }

  handleAgentUpload(requestId: string, device: Device, req: Request, res: Response): void {
    const entry = this.pending.get(requestId);
    if (!entry) {
      res.status(404).json({ error: 'Relay request not found or expired.' });
      return;
    }
    if (entry.userId !== device.userId || entry.targetDeviceId !== device.id) {
      res.status(403).json({ error: 'Device is not authorized for this relay request.' });
      return;
    }
    if (entry.claimed) {
      res.status(409).json({ error: 'Relay request has already been fulfilled.' });
      return;
    }

    entry.claimed = true;
    clearTimeout(entry.timer);
    this.pending.delete(requestId);

    const listenerRes = entry.listenerRes;
    if (listenerRes.destroyed || listenerRes.writableEnded) {
      res.status(499).json({ error: 'Listener disconnected.' });
      return;
    }

    const totalSize = Number(req.headers['x-ownify-total-size'] ?? 0);
    const rangeStart = Number(req.headers['x-ownify-range-start'] ?? 0);
    const rangeEnd = Number(req.headers['x-ownify-range-end'] ?? 0);
    const agentMime = String(req.headers['x-ownify-audio-mime'] ?? '').trim();
    const contentType = normalizeAudioMime(entry.fileName, agentMime || entry.fallbackMime);

    if (totalSize > 0 && Number.isFinite(rangeStart) && Number.isFinite(rangeEnd) && rangeEnd >= rangeStart) {
      const chunkLen = rangeEnd - rangeStart + 1;
      listenerRes.status(206);
      listenerRes.set('Content-Type', contentType);
      listenerRes.set('Content-Range', `bytes ${rangeStart}-${rangeEnd}/${totalSize}`);
      listenerRes.set('Content-Length', String(chunkLen));
      listenerRes.set('Accept-Ranges', 'bytes');
    } else {
      listenerRes.status(200);
      listenerRes.set('Content-Type', contentType);
      listenerRes.set('Accept-Ranges', 'bytes');
      if (req.headers['content-length']) {
        listenerRes.set('Content-Length', String(req.headers['content-length']));
      }
    }

    // Stream straight from agent upload socket -> listener response socket (RAM only, zero disk).
    req.pipe(listenerRes);

    req.once('end', () => {
      if (!res.headersSent) res.json({ ok: true });
    });
    req.once('error', () => {
      if (!listenerRes.writableEnded) listenerRes.end();
      if (!res.headersSent) res.status(502).json({ error: 'Upload stream interrupted.' });
    });
    listenerRes.once('error', () => {
      req.destroy();
    });
  }
}

export const relayBridge = new RelayBridge();
