import crypto from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { google } from 'googleapis';
import * as store from '../db/memoryStore.js';
import { ownifyStore } from '../db/ownifyStore.js';
import { optionalAuth, type AuthenticatedRequest } from '../middleware/auth.js';
import { generatePkcePair } from '../security/crypto.js';

export const router = express.Router();

interface PendingState {
  folderId: string;
  codeVerifier: string;
  ownifyUserId?: string;
  scope: string;
  createdAt: number;
}

interface CompletedSession {
  refreshToken: string;
  name?: string;
  email?: string;
  picture?: string;
  connectionId?: string;
  scope?: string;
  createdAt: number;
}

const pendingStates    = new Map<string, PendingState>();
const completedSessions = new Map<string, CompletedSession>();
const CLIENT_URL = process.env.CLIENT_URL ?? 'http://localhost:5173';

function oauthClient() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
  );
}

function removeExpiredEntries(): void {
  const expiry = Date.now() - 10 * 60 * 1000;
  for (const [key, value] of pendingStates) {
    if (value.createdAt < expiry) pendingStates.delete(key);
  }
  for (const [key, value] of completedSessions) {
    if (value.createdAt < expiry) completedSessions.delete(key);
  }
}

router.get('/google/start', optionalAuth, (req: AuthenticatedRequest, res: Response) => {
  removeExpiredEntries();
  if (
    !process.env.GOOGLE_CLIENT_ID ||
    !process.env.GOOGLE_CLIENT_SECRET ||
    !process.env.GOOGLE_REDIRECT_URI
  ) {
    return res.status(503).json({ error: 'Google sign-in is not configured on the server.' });
  }

  const driveScope =
    process.env.GOOGLE_DRIVE_SCOPE?.trim() === 'https://www.googleapis.com/auth/drive.file' ||
    process.env.GOOGLE_DRIVE_SCOPE?.trim() === 'drive.file'
      ? 'https://www.googleapis.com/auth/drive.file'
      : 'https://www.googleapis.com/auth/drive.readonly';

  const state = crypto.randomBytes(24).toString('hex');
  const { verifier, challenge } = generatePkcePair();
  pendingStates.set(state, {
    folderId: (req.query.folderId as string) ?? '',
    codeVerifier: verifier,
    ownifyUserId: req.ownifyUser?.id,
    scope: driveScope,
    createdAt: Date.now(),
  });
  const client = oauthClient();
  const authorizationUrl = client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: [
      driveScope,
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/userinfo.profile'
    ],
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256' as never,
  });
  res.json({ authorizationUrl, scope: driveScope, pkce: true });
});

router.get('/google/callback', async (req: Request, res: Response) => {
  const stateKey = req.query.state as string;
  const pending = pendingStates.get(stateKey);
  pendingStates.delete(stateKey);
  if (!pending) {
    return res.status(400).send('This Google sign-in session expired. Return to Ownify and try again.');
  }
  if (req.query.error) return res.redirect(`${CLIENT_URL}/?google_auth=cancelled`);

  try {
    const client = oauthClient();
    const { tokens } = await client.getToken({
      code: req.query.code as string,
      codeVerifier: pending.codeVerifier,
    });
    if (!tokens.refresh_token) {
      throw new Error('Google did not return a refresh token. Please try signing in again.');
    }

    client.setCredentials(tokens);
    const oauth2 = google.oauth2({ version: 'v2', auth: client });
    const userInfo = await oauth2.userinfo.get();

    // When initiated by an authenticated Ownify user, persist the Google token
    // encrypted at rest (AES-256-GCM) inside their StorageConnection record.
    let connectionId: string | undefined;
    if (pending.ownifyUserId) {
      const conn = ownifyStore.upsertStorageConnection(pending.ownifyUserId, {
        provider: 'google-drive',
        accountEmail: userInfo.data.email || undefined,
        accountName: userInfo.data.name || undefined,
        scope: pending.scope,
        credentialPlaintext: tokens.refresh_token,
        status: 'connected',
      });
      connectionId = conn.id;
    }

    completedSessions.set(stateKey, {
      refreshToken: tokens.refresh_token,
      name: userInfo.data.name || undefined,
      email: userInfo.data.email || undefined,
      picture: userInfo.data.picture || undefined,
      connectionId,
      scope: pending.scope,
      createdAt: Date.now(),
    });
    res.redirect(`${CLIENT_URL}/?google_auth=${encodeURIComponent(stateKey)}`);
  } catch (error: unknown) {
    res.redirect(
      `${CLIENT_URL}/?google_auth=error&message=${encodeURIComponent((error as Error).message)}`
    );
  }
});

router.get('/google/session', (req: Request, res: Response) => {
  const session = completedSessions.get(req.query.state as string);
  completedSessions.delete(req.query.state as string);
  if (!session) return res.status(404).json({ error: 'Google sign-in session expired.' });
  res.json({
    refreshToken: session.refreshToken,
    name: session.name,
    email: session.email,
    picture: session.picture,
    connectionId: session.connectionId,
    scope: session.scope,
  });
});

// POST /api/auth/google/revoke
// Revokes the user's OAuth refresh token directly with Google (removing Drive
// read-only permission grant) and wipes all matching cached sources/tracks/
// metadata from server memory and (when authenticated) encrypted connection storage.
router.post('/google/revoke', optionalAuth, async (req: AuthenticatedRequest, res: Response) => {
  const { refreshToken, sourceId, connectionId, revokeToken = true } = req.body as {
    refreshToken?: string;
    sourceId?: string;
    connectionId?: string;
    revokeToken?: boolean;
  };

  let tokenToRevoke = refreshToken?.trim() || undefined;
  let clearedSources = 0;

  if (connectionId && req.ownifyUser) {
    try {
      const decrypted = ownifyStore.getDecryptedCredential(req.ownifyUser.id, connectionId);
      if (!tokenToRevoke && decrypted) tokenToRevoke = decrypted;
      ownifyStore.revokeStorageConnection(req.ownifyUser.id, connectionId);
    } catch {
      // connection may already be revoked
    }
  }

  if (sourceId) {
    try {
      const source = store.getSource(sourceId);
      if (!tokenToRevoke && source.refreshToken) {
        tokenToRevoke = source.refreshToken;
      }
      if (store.removeSource(sourceId)) clearedSources += 1;
    } catch {
      // Source may already be cleared (e.g. after server restart)
    }
  }

  if (tokenToRevoke) {
    clearedSources += store.removeSourcesByRefreshToken(tokenToRevoke);
    for (const [key, session] of completedSessions.entries()) {
      if (session.refreshToken === tokenToRevoke) completedSessions.delete(key);
    }
  }

  let revoked = false;
  let alreadyRevoked = false;

  if (revokeToken && tokenToRevoke) {
    try {
      const client = oauthClient();
      await client.revokeToken(tokenToRevoke);
      revoked = true;
    } catch (err: unknown) {
      const message = (err as Error)?.message ?? '';
      if (/invalid_token|already/i.test(message)) {
        revoked = true;
        alreadyRevoked = true;
      } else {
        console.warn('Google token revoke warning:', message);
      }
    }
  }

  res.json({
    ok: true,
    revoked,
    alreadyRevoked,
    clearedSources,
    googlePermissionsUrl: 'https://myaccount.google.com/permissions',
  });
});
