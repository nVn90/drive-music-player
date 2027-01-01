import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

import {
  hashPassword,
  verifyPassword,
  encryptSecret,
  decryptSecret,
  createPlaybackToken,
  verifyPlaybackToken,
  generatePkcePair,
} from '../dist/security/crypto.js';
import { OwnifyStore } from '../dist/db/ownifyStore.js';
import { buildIceServers } from '../dist/realtime/iceConfig.js';
import {
  parseFolderLink,
  matches as driveMatches,
  isAllDriveSource,
  ALL_DRIVE_SENTINEL,
} from '../dist/providers/googleDriveProvider.js';
import { listFiles as localListFiles, streamFile as localStreamFile } from '../dist/providers/localProvider.js';
import { ApprovedFolderIndex } from '../../desktop-agent/indexer.mjs';
import { OwnifyDesktopAgent } from '../../desktop-agent/agent.mjs';
import { signalingHub } from '../dist/realtime/signalingHub.js';
import { relayBridge } from '../dist/realtime/relayBridge.js';
import { ownifyStore } from '../dist/db/ownifyStore.js';
import { router as ownifyAuthRouter } from '../dist/routes/ownifyAuth.js';
import { router as devicesRouter } from '../dist/routes/devices.js';
import { libraryRouter, sourcesManageRouter } from '../dist/routes/library.js';
import { router as playbackRouter } from '../dist/routes/playback.js';
import { playlistsRouter, favouritesRouter } from '../dist/routes/playlists.js';
import { router as syncRouter } from '../dist/routes/sync.js';

// ── 1. Cryptography & Security Helpers ───────────────────────────────────────

test('crypto: scrypt password hashing and verification', () => {
  const hash = hashPassword('StrongPassword123!');
  assert.ok(hash.startsWith('scrypt$'));
  assert.equal(verifyPassword('StrongPassword123!', hash), true);
  assert.equal(verifyPassword('WrongPassword', hash), false);
});

test('crypto: AES-256-GCM encryption round-trip and tamper rejection', () => {
  const secret = '1//0g_mock_google_refresh_token_secret';
  const encrypted = encryptSecret(secret);
  assert.equal(encrypted.alg, 'aes-256-gcm');
  assert.notEqual(encrypted.ciphertext, secret);
  assert.equal(decryptSecret(encrypted), secret);

  const tampered = { ...encrypted, tag: encrypted.tag.slice(0, -2) + 'AA' };
  assert.throws(() => decryptSecret(tampered));
});

test('crypto: short-lived playback token signing, tamper & expiration', () => {
  const valid = createPlaybackToken({
    sub: 'usr_1',
    sid: 'pbs_1',
    tid: 'trk_1',
    rid: 'ref_1',
    exp: Date.now() + 60_000,
  });
  const parsed = verifyPlaybackToken(valid);
  assert.equal(parsed?.sub, 'usr_1');
  assert.equal(parsed?.tid, 'trk_1');

  assert.equal(verifyPlaybackToken(`${valid}x`), null);

  const expired = createPlaybackToken({
    sub: 'usr_1',
    sid: 'pbs_1',
    tid: 'trk_1',
    rid: 'ref_1',
    exp: Date.now() - 1000,
  });
  assert.equal(verifyPlaybackToken(expired), null);
});

test('crypto: PKCE S256 verifier/challenge pair matches RFC 7636', () => {
  const { verifier, challenge } = generatePkcePair();
  const recomputed = crypto.createHash('sha256').update(verifier, 'utf8').digest('base64url');
  assert.equal(challenge, recomputed);
});

// ── 2. OwnifyStore: Identity, Isolation, Persistence & Deduplication ─────────

test('store: user isolation, encrypted credentials, and JSON persistence', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ownify-store-'));
  try {
    const store1 = new OwnifyStore(tmpDir);
    const alice = store1.registerUser({ email: 'alice@example.com', password: 'password123', displayName: 'Alice' });
    const bob = store1.registerUser({ email: 'bob@example.com', password: 'password456', displayName: 'Bob' });

    const conn = store1.upsertStorageConnection(alice.user.id, {
      provider: 'google-drive',
      accountEmail: 'alice@gmail.com',
      scope: 'drive.file',
      credentialPlaintext: 'mock_refresh_token_alice',
    });

    // Public shape never exposes encrypted credential
    assert.equal('encryptedCredential' in conn, false);
    assert.equal(store1.getDecryptedCredential(alice.user.id, conn.id), 'mock_refresh_token_alice');
    // Cross-user credential read strictly rejected
    assert.equal(store1.getDecryptedCredential(bob.user.id, conn.id), null);

    // Source isolation
    const src = store1.createSource(alice.user.id, {
      provider: 'google-drive',
      label: 'Alice Drive',
      connectionId: conn.id,
    });
    assert.equal(store1.getSource(bob.user.id, src.id), null);

    store1.flushToDisk();

    // Verify encrypted token is not stored in plaintext on disk
    const rawDisk = await fs.readFile(path.join(tmpDir, 'ownify-store.json'), 'utf8');
    assert.equal(rawDisk.includes('mock_refresh_token_alice'), false);

    // Verify reload preserves users & sources
    const store2 = new OwnifyStore(tmpDir);
    assert.ok(store2.getUserById(alice.user.id));
    assert.equal(store2.listSources(alice.user.id).length, 1);
    assert.equal(store2.listSources(bob.user.id).length, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('store: duplicate detection merges matching fingerprint/metadata but NOT raw filenames', () => {
  const store = new OwnifyStore();
  const { user } = store.registerUser({ email: 'dedupe@example.com', password: 'password123' });

  const localSrc = store.createSource(user.id, { provider: 'local-browser', label: 'Laptop' });
  const driveSrc = store.createSource(user.id, { provider: 'google-drive', label: 'Google Drive' });

  // Two files with identical filename "Track 01.mp3" and NO artist/title/fingerprint -> MUST stay separate
  store.upsertSourceTracks(user.id, localSrc.id, [
    { externalFileId: 'l1', name: 'Track 01.mp3', size: 1000, mimeType: 'audio/mpeg' },
    {
      externalFileId: 'l2',
      name: 'song-fp.flac',
      title: 'Midnight Echo',
      artist: 'Nova',
      duration: 210,
      size: 25_000_000,
      mimeType: 'audio/flac',
      fingerprint: 'sha256:abc123',
    },
  ]);

  const driveRes = store.upsertSourceTracks(user.id, driveSrc.id, [
    { externalFileId: 'd1', name: 'Track 01.mp3', size: 1000, mimeType: 'audio/mpeg' },
    {
      externalFileId: 'd2',
      name: 'midnight-copy.flac',
      title: 'Midnight Echo',
      artist: 'Nova',
      duration: 210,
      size: 25_000_000,
      mimeType: 'audio/flac',
      fingerprint: 'sha256:abc123',
    },
  ]);

  assert.equal(driveRes.linkedDuplicates, 1);
  const all = store.listTracks(user.id, { limit: 50 });
  // 2 separate "Track 01" tracks + 1 merged "Midnight Echo" track = 3 total
  assert.equal(all.total, 3);
  const merged = all.items.find((t) => t.title === 'Midnight Echo');
  assert.ok(merged);
  assert.equal(merged.sources.length, 2);
});

test('store: incremental sync & LWW conflict handling preserves newer records', () => {
  const store = new OwnifyStore();
  const { user } = store.registerUser({ email: 'sync@example.com', password: 'password123' });

  const newerTs = Date.now() + 10_000;
  const created = store.upsertPlaylist(user.id, {
    name: 'Road Trip',
    trackIds: ['trk_a', 'trk_b'],
    updatedAt: newerTs,
  });
  assert.equal(created.applied, true);

  // Stale client edit MUST NOT overwrite newer server playlist
  const stale = store.upsertPlaylist(user.id, {
    id: created.playlist.id,
    name: 'Old Name',
    trackIds: ['trk_a'],
    updatedAt: newerTs - 5_000,
  });
  assert.equal(stale.applied, false);
  assert.equal(store.getPlaylist(user.id, created.playlist.id)?.name, 'Road Trip');

  const fav = store.setFavourite(user.id, 'trk_a', true, newerTs);
  assert.equal(fav.applied, true);
  assert.equal(store.setFavourite(user.id, 'trk_a', false, newerTs - 1000).applied, false);

  const delta = store.pullSync(user.id, 0);
  assert.ok(delta.cursor >= 2);
  assert.equal(delta.playlists.length, 1);
  assert.equal(delta.favourites.filter((f) => !f.deletedAt).length, 1);
});

test('store: revoking a device invalidates its token and marks remote sources unavailable', () => {
  const store = new OwnifyStore();
  const { user } = store.registerUser({ email: 'dev@example.com', password: 'password123' });
  const { device, deviceToken } = store.registerDevice(user.id, {
    name: 'Studio PC',
    platform: 'windows',
    kind: 'desktop-agent',
  });
  const src = store.createSource(user.id, {
    provider: 'remote-desktop',
    label: 'Studio Library',
    deviceId: device.id,
  });
  assert.equal(store.authenticateDeviceToken(deviceToken)?.id, device.id);
  assert.equal(src.availability, 'remote');

  store.revokeDevice(user.id, device.id);
  assert.equal(store.authenticateDeviceToken(deviceToken), null);
  assert.equal(store.getSource(user.id, src.id)?.availability, 'unavailable');
});

test('store: revoking a Google connection clears encrypted credential and marks sources unavailable', () => {
  const store = new OwnifyStore();
  const { user } = store.registerUser({ email: 'gdrive@example.com', password: 'password123' });
  const conn = store.upsertStorageConnection(user.id, {
    provider: 'google-drive',
    accountEmail: 'me@gmail.com',
    credentialPlaintext: 'secret-token',
  });
  const src = store.createSource(user.id, {
    provider: 'google-drive',
    label: 'My Drive',
    connectionId: conn.id,
  });
  store.revokeStorageConnection(user.id, conn.id);
  assert.equal(store.getDecryptedCredential(user.id, conn.id), null);
  assert.equal(store.getSource(user.id, src.id)?.availability, 'unavailable');
});

// ── 3. Google Drive & Local Provider Checks ──────────────────────────────────

test('google-drive: link parsing, resourcekey, and sentinel matching', () => {
  assert.equal(driveMatches(ALL_DRIVE_SENTINEL), true);
  assert.equal(isAllDriveSource(ALL_DRIVE_SENTINEL), true);
  assert.equal(driveMatches('https://drive.google.com/drive/folders/abc123?resourcekey=rk_999'), true);
  assert.equal(driveMatches('https://example.com/file.mp3'), false);

  const parsed = parseFolderLink('https://drive.google.com/drive/folders/abc123?resourcekey=rk_999');
  assert.equal(parsed.folderId, 'abc123');
  assert.equal(parsed.resourceKey, 'rk_999');
});

test('local provider: lists audio files and blocks path traversal', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ownify-local-'));
  try {
    await fs.writeFile(path.join(tmpDir, 'song.mp3'), Buffer.from('FAKE_MP3_BYTES_0123456789'));
    await fs.writeFile(path.join(tmpDir, 'notes.txt'), 'not audio');

    const tracks = await localListFiles({ id: '1', provider: 'local', url: tmpDir });
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0].name, 'song.mp3');

    const traversalId = Buffer.from('../../etc/passwd', 'utf8').toString('base64url');
    await assert.rejects(() =>
      localStreamFile({
        ...tracks[0],
        providerFileId: traversalId,
        id: '1',
        provider: 'local',
        url: tmpDir,
      })
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

// ── 4. ICE / TURN Configuration ──────────────────────────────────────────────

test('iceConfig: builds STUN default and time-limited HMAC coturn TURN credentials', () => {
  const prevTurn = process.env.TURN_URLS;
  const prevSecret = process.env.TURN_STATIC_AUTH_SECRET;
  try {
    delete process.env.TURN_URLS;
    delete process.env.TURN_STATIC_AUTH_SECRET;
    const stunOnly = buildIceServers('usr_1');
    assert.equal(stunOnly.hasTurnRelay, false);
    assert.ok(stunOnly.iceServers.length >= 1);

    process.env.TURN_URLS = 'turn:turn.example.com:3478?transport=udp';
    process.env.TURN_STATIC_AUTH_SECRET = 'test-turn-secret';
    const withTurn = buildIceServers('usr_1');
    assert.equal(withTurn.hasTurnRelay, true);
    assert.equal(withTurn.iceServers.length, 2);
    assert.ok(withTurn.iceServers[1].username?.endsWith(':usr_1'));
    assert.ok(withTurn.iceServers[1].credential);
  } finally {
    if (prevTurn === undefined) delete process.env.TURN_URLS;
    else process.env.TURN_URLS = prevTurn;
    if (prevSecret === undefined) delete process.env.TURN_STATIC_AUTH_SECRET;
    else process.env.TURN_STATIC_AUTH_SECRET = prevSecret;
  }
});

// ── 5. Desktop Agent ApprovedFolderIndex ─────────────────────────────────────

test('desktop-agent: indexes only approved audio, computes fingerprint, blocks traversal', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ownify-agent-'));
  const outsideFile = path.join(os.tmpdir(), `ownify-secret-${Date.now()}.mp3`);
  try {
    const subDir = path.join(tmpRoot, 'Rock');
    await fs.mkdir(subDir);
    await fs.writeFile(path.join(subDir, 'anthem.flac'), Buffer.from('0123456789abcdef'));
    await fs.writeFile(path.join(subDir, 'cover.jpg'), Buffer.from('jpeg'));
    await fs.writeFile(outsideFile, Buffer.from('secret-outside'));

    const index = new ApprovedFolderIndex();
    const root = await index.approveFolder(tmpRoot, 'Music');
    const tracks = await index.scanApprovedFolders({ includeFingerprint: true });

    assert.equal(tracks.length, 1);
    assert.equal(tracks[0].name, 'anthem.flac');
    assert.equal(tracks[0].folderPath, 'Rock');
    assert.ok(tracks[0].fingerprint?.startsWith('sha256:'));
    // Opaque ID must not leak raw OS path
    assert.equal(tracks[0].externalFileId.includes(tmpRoot), false);

    // Valid range read works
    const rangeRes = await index.openRangeStream(tracks[0].externalFileId, 2, 4);
    assert.equal(rangeRes.start, 2);
    assert.equal(rangeRes.end, 5);
    rangeRes.stream?.destroy();

    // Path traversal outside approved root is rejected
    const badId = Buffer.from(`${root.id}:../${path.basename(outsideFile)}`, 'utf8').toString('base64url');
    await assert.rejects(() => index.resolveApprovedFilePath(badId));

    // Unapproved root ID is rejected
    const fakeRootId = Buffer.from(`deadbeef0000:Rock/anthem.flac`, 'utf8').toString('base64url');
    await assert.rejects(() => index.resolveApprovedFilePath(fakeRootId));
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
    await fs.rm(outsideFile, { force: true });
  }
});

// ── 6. HTTP API Integration Smoke Test ───────────────────────────────────────

test('api: end-to-end Ownify auth, devices, library, sync, playback & unauthorized checks', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', ownifyAuthRouter);
  app.use('/api/devices', devicesRouter);
  app.use('/api/library/sources', sourcesManageRouter);
  app.use('/api/library', libraryRouter);
  app.use('/api/playback', playbackRouter);
  app.use('/api/playlists', playlistsRouter);
  app.use('/api/favourites', favouritesRouter);
  app.use('/api/sync', syncRouter);

  async function api(route, { method = 'GET', token, body } = {}) {
    const { Readable, Duplex } = await import('node:stream');
    const http = await import('node:http');
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : Buffer.alloc(0);

    return new Promise((resolve, reject) => {
      const reqStream = new Readable({ read() {} });
      if (payload.length > 0) reqStream.push(payload);
      reqStream.push(null);

      const mockSocket = new Duplex({
        read() {},
        write(_chunk, _enc, cb) {
          cb();
        },
      });
      mockSocket.remoteAddress = '127.0.0.1';

      const req = Object.assign(reqStream, {
        url: `/api${route}`,
        method,
        headers: {
          host: '127.0.0.1',
          'content-type': 'application/json',
          'content-length': String(payload.length),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        socket: mockSocket,
      });

      const chunks = [];
      const res = new http.ServerResponse(req);
      res.write = (chunk) => {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return true;
      };
      res.end = (chunk) => {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: res.statusCode, json: raw ? JSON.parse(raw) : {} });
        } catch (err) {
          reject(err);
        }
        return res;
      };

      app.handle(req, res, (err) => {
        if (err) reject(err);
        else resolve({ status: 404, json: { error: 'Not found' } });
      });
    });
  }

  // Protected endpoints reject anonymous calls
  assert.equal((await api('/library/tracks')).status, 401);
  assert.equal((await api('/devices')).status, 401);
  assert.equal((await api('/sync')).status, 401);

  // Register user
  const reg = await api('/auth/register', {
    method: 'POST',
    body: { email: `api_${Date.now()}@example.com`, password: 'StrongPassword9!', displayName: 'Tester' },
  });
  assert.equal(reg.status, 201);
  const token = reg.json.token;

  // Register desktop device
  const devRes = await api('/devices/register', {
    method: 'POST',
    token,
    body: { name: 'Home PC', platform: 'windows', kind: 'desktop-agent' },
  });
  assert.equal(devRes.status, 201);
  const deviceId = devRes.json.device.id;

  // Create remote source and scan tracks into unified library
  const srcRes = await api('/library/sources', {
    method: 'POST',
    token,
    body: { provider: 'remote-desktop', label: 'Home PC Music', deviceId },
  });
  assert.equal(srcRes.status, 201);
  const scanRes = await api(`/library/sources/${srcRes.json.source.id}/scan`, {
    method: 'POST',
    token,
    body: {
      tracks: [
        {
          externalFileId: 'opaque_1',
          name: 'Skyline.flac',
          title: 'Skyline',
          artist: 'Echo',
          size: 102400,
          mimeType: 'audio/flac',
        },
      ],
    },
  });
  assert.equal(scanRes.status, 200);
  assert.equal(scanRes.json.added, 1);

  const search = await api('/library/search?q=skyline', { token });
  assert.equal(search.status, 200);
  assert.equal(search.json.total, 1);
  const trackId = search.json.items[0].id;

  // Remote desktop is offline -> resolve honestly returns 503 unavailable
  const resolveOffline = await api(`/playback/${trackId}/resolve`, { method: 'POST', token });
  assert.equal(resolveOffline.status, 503);
  assert.equal(resolveOffline.json.availability, 'unavailable');

  // Sync playlists & favourites
  const syncRes = await api('/sync', {
    method: 'POST',
    token,
    body: {
      since: 0,
      playlists: [{ name: 'Favorites Mix', trackIds: [trackId] }],
      favourites: [{ trackId, liked: true }],
    },
  });
  assert.equal(syncRes.status, 200);
  assert.ok(syncRes.json.playlists.length >= 1);
  assert.ok(syncRes.json.cursor >= 1);

  // Clear user library keeps account intact & isolates from other users
  const clearRes = await api('/library/clear', { method: 'POST', token });
  assert.equal(clearRes.status, 200);
  assert.equal(clearRes.json.clearedTracks, 1);
  assert.equal((await api('/library/tracks', { token })).json.total, 0);

  // Revoke device & logout
  assert.equal((await api(`/devices/${deviceId}/revoke`, { method: 'POST', token })).status, 200);
  assert.equal((await api('/auth/logout', { method: 'POST', token })).status, 200);
  assert.equal((await api('/auth/me', { token })).status, 401);
});

// ── 7. Signaling Hub & Desktop Agent Protocol ────────────────────────────────

test('desktop-agent & signalingHub: WS URL normalization, presence tracking & auth rejection', async () => {
  const { Duplex } = await import('node:stream');
  const { EventEmitter } = await import('node:events');

  const agent = new OwnifyDesktopAgent({
    serverUrl: 'https://music.example.com/',
    deviceToken: 'dev_tok_test',
  });
  assert.equal(agent.getWsUrl(), 'wss://music.example.com/ws/device?token=dev_tok_test');
  agent.stop();

  const localAgent = new OwnifyDesktopAgent({
    serverUrl: 'http://localhost:4000',
    deviceToken: 'dev_tok_local',
  });
  assert.equal(localAgent.getWsUrl(), 'ws://localhost:4000/ws/device?token=dev_tok_local');
  localAgent.stop();

  // Attach signalingHub to mock server EventEmitter and verify invalid token gets 401
  const fakeServer = new EventEmitter();
  signalingHub.attach(fakeServer);
  assert.equal(signalingHub.isDeviceOnline('dev_nonexistent'), false);

  const written = [];
  const fakeSocket = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      written.push(chunk.toString('utf8'));
      cb();
    },
  });
  fakeServer.emit(
    'upgrade',
    { url: '/ws/device?token=invalid_token', headers: { host: 'localhost:4000' } },
    fakeSocket,
    Buffer.alloc(0)
  );
  assert.ok(written.join('').startsWith('HTTP/1.1 401 Unauthorized'));

  const writtenSig = [];
  const fakeSigSocket = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      writtenSig.push(chunk.toString('utf8'));
      cb();
    },
  });
  fakeServer.emit(
    'upgrade',
    { url: '/ws/signaling?playbackToken=bad.token', headers: { host: 'localhost:4000' } },
    fakeSigSocket,
    Buffer.alloc(0)
  );
  assert.ok(writtenSig.join('').startsWith('HTTP/1.1 401 Unauthorized'));

  // Regression test: valid /ws/device upgrade must emit EXACTLY \r\n\r\n (never \r\n\r\n\r\n)
  // before the first WebSocket frame, or strict clients (Node undici/Nginx) abort with 1006.
  const { user: wsUser } = ownifyStore.registerUser({
    email: `ws_${Date.now()}@example.com`,
    password: 'StrongPassword9!',
  });
  const { device: wsDev, deviceToken: wsDevTok } = ownifyStore.registerDevice(wsUser.id, {
    name: 'WS Test PC',
    kind: 'desktop-agent',
  });
  const chunks = [];
  const validSocket = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
  });
  fakeServer.emit(
    'upgrade',
    {
      url: `/ws/device?token=${encodeURIComponent(wsDevTok)}`,
      headers: { host: 'localhost:4000', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
    },
    validSocket,
    Buffer.alloc(0)
  );
  const rawBytes = Buffer.concat(chunks);
  const headerEnd = rawBytes.indexOf('\r\n\r\n');
  assert.ok(headerEnd > 0, 'Expected HTTP 101 header terminator');
  const headerText = rawBytes.subarray(0, headerEnd).toString('utf8');
  assert.ok(headerText.startsWith('HTTP/1.1 101 Switching Protocols'));
  assert.ok(headerText.includes('Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo='));
  // First byte immediately after \r\n\r\n MUST be 0x81 (FIN + text frame), NOT 0x0d (\r)
  assert.equal(rawBytes[headerEnd + 4], 0x81);
  assert.equal(signalingHub.isDeviceOnline(wsDev.id), true);
  signalingHub.disconnectDevice(wsDev.id, 'test complete');
});

// ── 8. Ephemeral Pass-Through Relay Bridge (Option A) ────────────────────────

test('relayBridge: pipes agent byte range straight to listener, rejects unauthorized & replay', async () => {
  const { Readable } = await import('node:stream');
  const http = await import('node:http');

  function makeReq(headers = {}, bodyBuf = Buffer.alloc(0)) {
    const req = new Readable({ read() {} });
    if (bodyBuf.length > 0) req.push(bodyBuf);
    req.push(null);
    return Object.assign(req, { headers });
  }

  function makeRes() {
    const chunks = [];
    const headers = {};
    const res = new http.ServerResponse({ method: 'GET', url: '/' });
    res.set = (k, v) => {
      headers[k.toLowerCase()] = v;
      return res;
    };
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.json = (obj) => {
      chunks.push(Buffer.from(JSON.stringify(obj)));
      res.end();
      return res;
    };
    res.write = (chunk) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    };
    const done = new Promise((resolve) => {
      const origEnd = res.end.bind(res);
      res.end = (chunk) => {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        origEnd();
        resolve({ status: res.statusCode, headers, body: Buffer.concat(chunks) });
        return res;
      };
    });
    return { res, done };
  }

  const listenerReq = makeReq();
  const listener = makeRes();
  relayBridge.register({
    requestId: 'rly_test_1',
    userId: 'usr_owner',
    targetDeviceId: 'dev_pc',
    fileName: 'track.flac',
    fallbackMime: 'audio/flac',
    listenerReq,
    listenerRes: listener.res,
  });

  // Wrong device MUST be rejected with 403 and NOT claim the request
  const intruderReq = makeReq();
  const intruderRes = makeRes();
  relayBridge.handleAgentUpload(
    'rly_test_1',
    { id: 'dev_evil', userId: 'usr_owner' },
    intruderReq,
    intruderRes.res
  );
  assert.equal((await intruderRes.done).status, 403);

  // Authorized device streams bytes directly into listener response
  const audioBytes = Buffer.from('FLAC_STREAM_PAYLOAD_BYTES_123456');
  const agentReq = makeReq(
    {
      'x-ownify-audio-mime': 'audio/flac',
      'x-ownify-total-size': '100',
      'x-ownify-range-start': '0',
      'x-ownify-range-end': String(audioBytes.length - 1),
    },
    audioBytes
  );
  const agentRes = makeRes();
  relayBridge.handleAgentUpload(
    'rly_test_1',
    { id: 'dev_pc', userId: 'usr_owner' },
    agentReq,
    agentRes.res
  );

  const [listenerOut, agentOut] = await Promise.all([listener.done, agentRes.done]);
  assert.equal(agentOut.status, 200);
  assert.equal(listenerOut.status, 206);
  assert.equal(listenerOut.headers['content-type'], 'audio/flac');
  assert.equal(listenerOut.headers['content-range'], `bytes 0-${audioBytes.length - 1}/100`);
  assert.deepEqual(listenerOut.body, audioBytes);

  // Replay of single-use requestId MUST return 404
  const replayReq = makeReq();
  const replayRes = makeRes();
  relayBridge.handleAgentUpload(
    'rly_test_1',
    { id: 'dev_pc', userId: 'usr_owner' },
    replayReq,
    replayRes.res
  );
  assert.equal((await replayRes.done).status, 404);
});
