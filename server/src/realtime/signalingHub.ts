import crypto from 'node:crypto';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { ownifyStore } from '../db/ownifyStore.js';
import { verifyPlaybackToken } from '../security/crypto.js';

// ── Minimal zero-dependency RFC 6455 WebSocket helper ────────────────────────
// Handles HTTP upgrade, text frame encoding/decoding (<= 1 MiB messages),
// ping/pong, and clean close without adding an external `ws` dependency.

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 1024 * 1024;

interface WsClient {
  socket: Duplex;
  send(obj: Record<string, unknown>): void;
  close(code?: number, reason?: string): void;
}

function acceptKey(secWebSocketKey: string): string {
  return crypto
    .createHash('sha1')
    .update(secWebSocketKey + WS_GUID, 'utf8')
    .digest('base64');
}

function encodeTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81; // FIN + text
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function encodeControlFrame(opcode: number, payload = Buffer.alloc(0)): Buffer {
  const header = Buffer.from([0x80 | opcode, payload.length]);
  return Buffer.concat([header, payload]);
}

function upgradeToWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  onMessage: (text: string) => void,
  onClose: () => void
): WsClient | null {
  const key = req.headers['sec-websocket-key'];
  if (typeof key !== 'string' || !key) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = acceptKey(key);
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n')
  );

  let closed = false;
  let buffer = Buffer.alloc(0);

  const client: WsClient = {
    socket,
    send(obj) {
      if (closed || socket.destroyed) return;
      try {
        socket.write(encodeTextFrame(JSON.stringify(obj)));
      } catch {
        // socket closed mid-write
      }
    },
    close(code = 1000, reason = '') {
      if (closed) return;
      closed = true;
      try {
        const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 120);
        const body = Buffer.alloc(2 + reasonBuf.length);
        body.writeUInt16BE(code, 0);
        reasonBuf.copy(body, 2);
        socket.write(encodeControlFrame(0x8, body));
      } catch {
        // ignore write errors during close
      }
      socket.end();
      onClose();
    },
  };

  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const byte0 = buffer[0];
      const byte1 = buffer[1];
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLen = byte1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        const bigLen = buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_FRAME_BYTES)) {
          client.close(1009, 'Message too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_FRAME_BYTES) {
        client.close(1009, 'Message too large');
        return;
      }

      const maskLen = masked ? 4 : 0;
      const frameEnd = offset + maskLen + payloadLen;
      if (buffer.length < frameEnd) return;

      const payload = Buffer.from(buffer.subarray(offset + maskLen, frameEnd));
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= mask[i & 3];
        }
      }
      buffer = buffer.subarray(frameEnd);

      if (opcode === 0x8) {
        client.close(1000);
        return;
      }
      if (opcode === 0x9) {
        // Ping → Pong
        if (!socket.destroyed) socket.write(encodeControlFrame(0xA, payload.subarray(0, 125)));
        continue;
      }
      if (opcode === 0x1) {
        onMessage(payload.toString('utf8'));
      }
    }
  });

  socket.on('close', () => {
    if (!closed) {
      closed = true;
      onClose();
    }
  });
  socket.on('error', () => {
    if (!closed) {
      closed = true;
      onClose();
    }
  });

  return client;
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  socket.write(
    `HTTP/1.1 ${status} ${message}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${message}`
  );
  socket.destroy();
}

// ── Ownify Signaling Hub (/ws/device & /ws/signaling) ────────────────────────

class SignalingHub {
  private readonly deviceSockets = new Map<string, WsClient>(); // deviceId -> ws
  private readonly sessionListeners = new Map<string, WsClient>(); // playbackSessionId -> listener ws

  isDeviceOnline(deviceId: string): boolean {
    return this.deviceSockets.has(deviceId);
  }

  sendToDevice(deviceId: string, message: Record<string, unknown>): boolean {
    const client = this.deviceSockets.get(deviceId);
    if (!client) return false;
    client.send(message);
    return true;
  }

  disconnectDevice(deviceId: string, reason = 'Device revoked'): void {
    const client = this.deviceSockets.get(deviceId);
    if (client) {
      this.deviceSockets.delete(deviceId);
      client.close(4003, reason);
    }
  }

  attach(server: HttpServer): void {
    server.on('upgrade', (req, socket, _head) => {
      let url: URL;
      try {
        url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      } catch {
        rejectUpgrade(socket, 400, 'Bad Request');
        return;
      }

      if (url.pathname === '/ws/device') {
        this.handleDeviceUpgrade(req, socket, url);
        return;
      }
      if (url.pathname === '/ws/signaling') {
        this.handleSignalingUpgrade(req, socket, url);
        return;
      }
      rejectUpgrade(socket, 404, 'Not Found');
    });
  }

  private handleDeviceUpgrade(req: IncomingMessage, socket: Duplex, url: URL): void {
    const headerToken = req.headers['x-ownify-device-token'];
    const token =
      (typeof headerToken === 'string' ? headerToken.trim() : '') ||
      url.searchParams.get('token') ||
      '';
    const device = ownifyStore.authenticateDeviceToken(token);
    if (!device) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    const previous = this.deviceSockets.get(device.id);
    if (previous) previous.close(4000, 'Replaced by new connection');

    let registered = false;
    const ws = upgradeToWebSocket(
      req,
      socket,
      (raw) => {
        try {
          const msg = JSON.parse(raw) as Record<string, unknown>;
          if (msg.type === 'heartbeat') {
            ownifyStore.updateDeviceStatus(device.userId, device.id, 'online');
            ws?.send({ type: 'heartbeat_ack', ts: Date.now() });
            return;
          }
          // Desktop Agent sending WebRTC answer/offer/ICE back to an active listener session
          if (
            (msg.type === 'sdp_offer' || msg.type === 'sdp_answer' || msg.type === 'ice_candidate') &&
            typeof msg.sessionId === 'string'
          ) {
            const session = ownifyStore.getPlaybackSession(msg.sessionId);
            if (!session || session.targetDeviceId !== device.id || session.userId !== device.userId) {
              ws?.send({ type: 'error', message: 'Unauthorized playback session' });
              return;
            }
            const listener = this.sessionListeners.get(session.id);
            listener?.send({
              type: msg.type,
              sessionId: session.id,
              payload: msg.payload,
            });
          }
        } catch {
          ws?.send({ type: 'error', message: 'Invalid JSON frame' });
        }
      },
      () => {
        if (registered && this.deviceSockets.get(device.id) === ws) {
          this.deviceSockets.delete(device.id);
          try {
            const current = ownifyStore.getDevice(device.userId, device.id);
            if (current && !current.revokedAt) {
              ownifyStore.updateDeviceStatus(device.userId, device.id, 'offline');
            }
          } catch {
            // device may have been revoked
          }
        }
      }
    );

    if (!ws) return;
    registered = true;
    this.deviceSockets.set(device.id, ws);
    ownifyStore.updateDeviceStatus(device.userId, device.id, 'online');
    ws.send({ type: 'connected', deviceId: device.id, ts: Date.now() });
  }

  private handleSignalingUpgrade(req: IncomingMessage, socket: Duplex, url: URL): void {
    const authHeader = req.headers.authorization;
    const bearer =
      typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')
        ? authHeader.slice(7).trim()
        : '';
    const token = bearer || url.searchParams.get('playbackToken') || '';
    const payload = verifyPlaybackToken(token);
    if (!payload) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    const session = ownifyStore.getPlaybackSession(payload.sid);
    if (!session || session.userId !== payload.sub || session.trackId !== payload.tid) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }

    const targetDeviceId = session.targetDeviceId;
    const ref = ownifyStore.getSourceFileRef(session.userId, session.sourceRefId);
    const agent = targetDeviceId ? this.deviceSockets.get(targetDeviceId) : undefined;
    if (!agent || !ref) {
      rejectUpgrade(socket, 503, 'Source device offline');
      return;
    }

    const ws = upgradeToWebSocket(
      req,
      socket,
      (raw) => {
        try {
          const active = ownifyStore.getPlaybackSession(session.id);
          if (!active) {
            ws?.close(4001, 'Playback session expired');
            return;
          }
          const msg = JSON.parse(raw) as Record<string, unknown>;
          if (msg.type === 'sdp_offer' || msg.type === 'sdp_answer' || msg.type === 'ice_candidate') {
            const currentAgent = targetDeviceId ? this.deviceSockets.get(targetDeviceId) : undefined;
            currentAgent?.send({
              type: msg.type,
              sessionId: session.id,
              payload: msg.payload,
            });
          }
        } catch {
          ws?.send({ type: 'error', message: 'Invalid JSON frame' });
        }
      },
      () => {
        if (this.sessionListeners.get(session.id) === ws) {
          this.sessionListeners.delete(session.id);
        }
      }
    );

    if (!ws) return;
    this.sessionListeners.set(session.id, ws);
    ws.send({
      type: 'signaling_ready',
      sessionId: session.id,
      targetDeviceId,
      expiresAt: session.expiresAt,
    });

    // Dispatch playback request to the authorized desktop agent (opaque fileId only)
    agent.send({
      type: 'playback_request',
      sessionId: session.id,
      fileId: ref.externalFileId,
      expiresAt: session.expiresAt,
    });
  }
}

export const signalingHub = new SignalingHub();
