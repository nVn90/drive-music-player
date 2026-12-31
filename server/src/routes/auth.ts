import crypto from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { google } from 'googleapis';
import * as store from '../db/memoryStore.js';

export const router = express.Router();

interface PendingState {
  folderId: string;
  createdAt: number;
}

interface CompletedSession {
  refreshToken: string;
  name?: string;
  email?: string;
  picture?: string;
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

router.get('/google/start', (req: Request, res: Response) => {
  removeExpiredEntries();
  if (
    !process.env.GOOGLE_CLIENT_ID ||
    !process.env.GOOGLE_CLIENT_SECRET ||
    !process.env.GOOGLE_REDIRECT_URI
  ) {
    return res.status(503).json({ error: 'Google sign-in is not configured on the server.' });
  }

  const state = crypto.randomBytes(24).toString('hex');
  pendingStates.set(state, { folderId: (req.query.folderId as string) ?? '', createdAt: Date.now() });
  const client = oauthClient();
  const authorizationUrl = client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: [
      'https://www.googleapis.com/auth/drive.readonly',
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/userinfo.profile'
    ],
    state,
  });
  res.json({ authorizationUrl });
});

router.get('/google/callback', async (req: Request, res: Response) => {
  const pending = pendingStates.get(req.query.state as string);
  pendingStates.delete(req.query.state as string);
  if (!pending) {
    return res.status(400).send('This Google sign-in session expired. Return to the music player and try again.');
  }
  if (req.query.error) return res.redirect(`${CLIENT_URL}/?google_auth=cancelled`);

  try {
    const client = oauthClient();
    const { tokens } = await client.getToken(req.query.code as string);
    if (!tokens.refresh_token) {
      throw new Error('Google did not return a refresh token. Please try signing in again.');
    }
    
    client.setCredentials(tokens);
    const oauth2 = google.oauth2({ version: 'v2', auth: client });
    const userInfo = await oauth2.userinfo.get();
    
    completedSessions.set(req.query.state as string, {
      refreshToken: tokens.refresh_token,
      name: userInfo.data.name || undefined,
      email: userInfo.data.email || undefined,
      picture: userInfo.data.picture || undefined,
      createdAt: Date.now(),
    });
    res.redirect(`${CLIENT_URL}/?google_auth=${encodeURIComponent(req.query.state as string)}`);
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
    picture: session.picture
  });
});

// POST /api/auth/google/revoke
// Revokes the user's OAuth refresh token directly with Google (removing Drive
// read-only permission grant) and wipes all matching cached sources/tracks/
// metadata from server memory.
router.post('/google/revoke', async (req: Request, res: Response) => {
  const { refreshToken, sourceId, revokeToken = true } = req.body as {
    refreshToken?: string;
    sourceId?: string;
    revokeToken?: boolean;
  };

  let tokenToRevoke = refreshToken?.trim() || undefined;
  let clearedSources = 0;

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
