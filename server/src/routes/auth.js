import crypto from 'node:crypto';
import express from 'express';
import { google } from 'googleapis';

export const router = express.Router();

const pendingStates = new Map();
const completedSessions = new Map();
const CLIENT_URL = process.env.CLIENT_URL || 'http://localhost:5173';

function oauthClient() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
  );
}

function removeExpiredEntries() {
  const expiry = Date.now() - 10 * 60 * 1000;
  for (const [key, value] of pendingStates) {
    if (value.createdAt < expiry) pendingStates.delete(key);
  }
  for (const [key, value] of completedSessions) {
    if (value.createdAt < expiry) completedSessions.delete(key);
  }
}

router.get('/google/start', (req, res) => {
  removeExpiredEntries();
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET || !process.env.GOOGLE_REDIRECT_URI) {
    return res.status(503).json({ error: 'Google sign-in is not configured on the server.' });
  }

  const state = crypto.randomBytes(24).toString('hex');
  pendingStates.set(state, { folderId: req.query.folderId || '', createdAt: Date.now() });
  const client = oauthClient();
  const authorizationUrl = client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: ['https://www.googleapis.com/auth/drive.readonly'],
    state,
  });
  res.json({ authorizationUrl });
});

router.get('/google/callback', async (req, res) => {
  const pending = pendingStates.get(req.query.state);
  pendingStates.delete(req.query.state);
  if (!pending) return res.status(400).send('This Google sign-in session expired. Return to the music player and try again.');
  if (req.query.error) return res.redirect(`${CLIENT_URL}/?google_auth=cancelled`);

  try {
    const client = oauthClient();
    const { tokens } = await client.getToken(req.query.code);
    if (!tokens.refresh_token) throw new Error('Google did not return a refresh token. Please try signing in again.');
    completedSessions.set(req.query.state, { refreshToken: tokens.refresh_token, createdAt: Date.now() });
    res.redirect(`${CLIENT_URL}/?google_auth=${encodeURIComponent(req.query.state)}`);
  } catch (error) {
    res.redirect(`${CLIENT_URL}/?google_auth=error&message=${encodeURIComponent(error.message)}`);
  }
});

router.get('/google/session', (req, res) => {
  const session = completedSessions.get(req.query.state);
  completedSessions.delete(req.query.state);
  if (!session) return res.status(404).json({ error: 'Google sign-in session expired.' });
  res.json({ refreshToken: session.refreshToken });
});