#!/usr/bin/env node
/**
 * Ownify Desktop Agent — Runnable Node 22+ Companion Process
 *
 * Connects approved local music folders to your Ownify control plane over
 * outbound HTTPS + WSS (`/ws/device`) with zero open inbound router ports.
 *
 * Usage:
 *   OWNIFY_SERVER_URL=https://music.example.com \
 *   OWNIFY_DEVICE_TOKEN=<token-from-register> \
 *   node desktop-agent/agent.mjs /path/to/music [/more/folders...]
 *
 * Security:
 *  - Only explicitly passed directories are indexed and readable.
 *  - Raw OS paths are never sent to Ownify servers or remote listeners.
 *  - Supports optional metadata scan sync if OWNIFY_SESSION_TOKEN & OWNIFY_SOURCE_ID are set.
 */

import path from 'node:path';
import { Readable } from 'node:stream';
import { ApprovedFolderIndex } from './indexer.mjs';

const HEARTBEAT_INTERVAL_MS = 25_000;
const INITIAL_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;

export class OwnifyDesktopAgent {
  constructor({
    serverUrl,
    deviceToken,
    sessionToken,
    sourceId,
    folderIndex,
    includeFingerprint = true,
    onPlaybackRequest,
  }) {
    if (!serverUrl) throw new Error('serverUrl is required');
    if (!deviceToken) throw new Error('deviceToken is required');
    this.serverUrl = serverUrl.replace(/\/+$/, '');
    this.deviceToken = deviceToken;
    this.sessionToken = sessionToken;
    this.sourceId = sourceId;
    this.folderIndex = folderIndex ?? new ApprovedFolderIndex();
    this.includeFingerprint = includeFingerprint;
    this.onPlaybackRequest = onPlaybackRequest;

    this.ws = null;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.reconnectDelayMs = INITIAL_RECONNECT_MS;
    this.stopped = false;
  }

  getWsUrl() {
    const url = new URL(this.serverUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.pathname = '/ws/device';
    url.searchParams.set('token', this.deviceToken);
    return url.toString();
  }

  async syncMetadata() {
    if (!this.sessionToken || !this.sourceId) {
      console.warn(
        '[ownify-agent] skipping metadata sync: OWNIFY_SESSION_TOKEN or OWNIFY_SOURCE_ID is missing. ' +
        'Regenerate the command in Ownify -> Account -> Devices.'
      );
      return null;
    }
    console.log('[ownify-agent] scanning approved music folder(s)...');
    const tracks = await this.folderIndex.scanApprovedFolders({
      includeFingerprint: this.includeFingerprint,
    });
    console.log(`[ownify-agent] found ${tracks.length} supported audio file(s).`);
    if (tracks.length === 0) {
      console.warn('[ownify-agent] no supported audio files found in the approved folder(s).');
      return { added: 0, updated: 0, linkedDuplicates: 0, trackCount: 0 };
    }

    const batchSize = 200;
    let totalAdded = 0;
    let totalUpdated = 0;
    let totalLinked = 0;
    let lastCount = 0;
    const totalBatches = Math.ceil(tracks.length / batchSize);

    for (let i = 0; i < tracks.length; i += batchSize) {
      const chunk = tracks.slice(i, i + batchSize);
      const batchNum = Math.floor(i / batchSize) + 1;
      const isLast = i + batchSize >= tracks.length;
      const res = await fetch(
        `${this.serverUrl}/api/library/sources/${encodeURIComponent(this.sourceId)}/scan`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Ownify-Device-Token': this.deviceToken,
            Authorization: `Bearer ${this.sessionToken}`,
          },
          body: JSON.stringify({ tracks: chunk, markMissingUnavailable: isLast }),
        }
      );
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Metadata sync batch ${batchNum}/${totalBatches} failed (${res.status}): ${errText}`);
      }
      const data = await res.json();
      totalAdded += data.added ?? 0;
      totalUpdated += data.updated ?? 0;
      totalLinked += data.linkedDuplicates ?? 0;
      lastCount = data.trackCount ?? lastCount;
      console.log(
        `[ownify-agent] synced batch ${batchNum}/${totalBatches} (+${data.added ?? 0} added, ${data.updated ?? 0} updated, ${data.linkedDuplicates ?? 0} linked)`
      );
    }

    console.log(
      `[ownify-agent] sync complete! ${lastCount} track(s) visible on Ownify (${totalAdded} added, ${totalUpdated} updated, ${totalLinked} linked).`
    );
    return { added: totalAdded, updated: totalUpdated, linkedDuplicates: totalLinked, trackCount: lastCount };
  }

  start() {
    if (typeof globalThis.WebSocket !== 'function') {
      throw new Error('Global WebSocket is required (Node.js 22+).');
    }
    this.stopped = false;
    this.connect();
  }

  connect() {
    if (this.stopped) return;
    const safeUrl = new URL(this.getWsUrl());
    safeUrl.searchParams.delete('token');
    console.log(`[ownify-agent] connecting to ${safeUrl.toString()}...`);
    const ws = new globalThis.WebSocket(this.getWsUrl());
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.reconnectDelayMs = INITIAL_RECONNECT_MS;
      this.startHeartbeat();
      void this.syncMetadata().catch((err) => {
        console.warn('[ownify-agent] metadata sync warning:', err.message);
      });
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }

      if (msg.type === 'connected') {
        console.log(`[ownify-agent] connected as device ${msg.deviceId}`);
      } else if (msg.type === 'playback_request') {
        this.handlePlaybackRequest(msg);
      } else if (msg.type === 'relay_range_request') {
        void this.handleRelayRangeRequest(msg);
      }
    });

    ws.addEventListener('close', (event) => {
      this.stopHeartbeat();
      if (this.stopped) return;
      if (event.code === 4003) {
        console.error('[ownify-agent] device revoked by user — stopping.');
        this.stopped = true;
        return;
      }
      console.warn(
        `[ownify-agent] connection closed (code=${event.code}${event.reason ? `, reason=${event.reason}` : ''}). Reconnecting...`
      );
      this.scheduleReconnect();
    });

    ws.addEventListener('error', (event) => {
      const msg = event?.message || event?.error?.message || 'WebSocket connection failed';
      console.warn(`[ownify-agent] connection error: ${msg}`);
    });
  }

  async handleRelayRangeRequest(msg) {
    const { requestId, fileId, start = 0, maxBytes = 1024 * 1024 } = msg;
    if (!requestId || !fileId) return;
    try {
      const result = await this.folderIndex.openRangeStream(fileId, start, maxBytes);
      const bodyStream = result.stream ? Readable.toWeb(result.stream) : new Uint8Array(0);
      const uploadRes = await fetch(
        `${this.serverUrl}/api/playback/relay-upload/${encodeURIComponent(requestId)}`,
        {
          method: 'POST',
          headers: {
            'X-Ownify-Device-Token': this.deviceToken,
            'Content-Type': 'application/octet-stream',
            'X-Ownify-Audio-Mime': result.mimeType,
            'X-Ownify-Total-Size': String(result.totalSize),
            'X-Ownify-Range-Start': String(result.start),
            'X-Ownify-Range-End': String(result.end),
          },
          body: bodyStream,
          ...(result.stream ? { duplex: 'half' } : {}),
        }
      );
      if (!uploadRes.ok) {
        console.warn(`[ownify-agent] relay upload ${requestId} failed (${uploadRes.status})`);
      }
    } catch (err) {
      console.warn(`[ownify-agent] rejected relay request ${requestId}: ${err.message}`);
    }
  }

  handlePlaybackRequest(msg) {
    if (typeof this.onPlaybackRequest === 'function') {
      this.onPlaybackRequest(msg, (out) => {
        if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(out));
      });
      return;
    }
    // Validate requested file stays strictly inside an approved folder.
    // Full WebRTC SDP/DataChannel media pumping requires a native WebRTC peer
    // runtime (e.g. Tauri + webrtc-rs or wrtc).
    void this.folderIndex
      .resolveApprovedFilePath(msg.fileId)
      .then(() => {
        console.log(`[ownify-agent] authorized playback request ${msg.sessionId}`);
      })
      .catch((err) => {
        console.warn(`[ownify-agent] rejected playback request ${msg.sessionId}: ${err.message}`);
      });
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws?.readyState === 1) {
        this.ws.send(JSON.stringify({ type: 'heartbeat' }));
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    const jitter = Math.floor(Math.random() * 400);
    const delay = Math.min(this.reconnectDelayMs + jitter, MAX_RECONNECT_MS);
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, MAX_RECONNECT_MS);
    console.log(`[ownify-agent] retrying in ${Math.round(delay / 1000)}s...`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  stop() {
    this.stopped = true;
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, 'Agent shutting down');
      } catch {
        // ignore close errors
      }
      this.ws = null;
    }
  }
}

// Run as standalone CLI when executed directly
  const isDirectRun = (() => {
    if (!process.argv[1]) return false;
    const scriptPath = decodeURIComponent(new URL(import.meta.url).pathname).replace(/^\/([a-zA-Z]:)/, '$1');
    return path.resolve(process.argv[1]) === path.resolve(scriptPath);
  })();

if (isDirectRun) {
  const serverUrl = process.env.OWNIFY_SERVER_URL;
  const deviceToken = process.env.OWNIFY_DEVICE_TOKEN;
  const folders = process.argv.slice(2);

  if (!serverUrl || !deviceToken || folders.length === 0) {
    console.error(
      'Usage: OWNIFY_SERVER_URL=<url> OWNIFY_DEVICE_TOKEN=<token> node desktop-agent/agent.mjs <folder1> [folder2...]'
    );
    process.exit(1);
  }

  const index = new ApprovedFolderIndex();
  for (const folder of folders) {
    const root = await index.approveFolder(folder);
    console.log(`[ownify-agent] approved folder "${root.label}"`);
  }

  const agent = new OwnifyDesktopAgent({
    serverUrl,
    deviceToken,
    sessionToken: process.env.OWNIFY_SESSION_TOKEN,
    sourceId: process.env.OWNIFY_SOURCE_ID,
    folderIndex: index,
  });

  const shutdown = () => {
    console.log('\n[ownify-agent] shutting down...');
    agent.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  agent.start();
}
