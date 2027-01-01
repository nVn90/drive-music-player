import express, { type Response } from 'express';
import { ownifyStore } from '../db/ownifyStore.js';
import {
  createRateLimiter,
  requireAuth,
  type AuthenticatedRequest,
} from '../middleware/auth.js';

export const router = express.Router();

const authLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 20,
  message: 'Too many authentication attempts. Please wait a minute and try again.',
});

// POST /api/auth/register
router.post('/register', authLimiter, (req, res: Response) => {
  try {
    const { email, password, displayName } = req.body as {
      email?: string;
      password?: string;
      displayName?: string;
    };
    const result = ownifyStore.registerUser({
      email: email ?? '',
      password: password ?? '',
      displayName,
    });
    res.status(201).json({
      user: result.user,
      token: result.token,
      expiresAt: result.session.expiresAt,
    });
  } catch (err: unknown) {
    const error = err as Error & { status?: number };
    res.status(error.status ?? 400).json({ error: error.message });
  }
});

// POST /api/auth/login
router.post('/login', authLimiter, (req, res: Response) => {
  try {
    const { email, password } = req.body as { email?: string; password?: string };
    const result = ownifyStore.loginUser({
      email: email ?? '',
      password: password ?? '',
    });
    res.json({
      user: result.user,
      token: result.token,
      expiresAt: result.session.expiresAt,
    });
  } catch (err: unknown) {
    const error = err as Error & { status?: number };
    res.status(error.status ?? 401).json({ error: error.message });
  }
});

// POST /api/auth/logout
router.post('/logout', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  if (req.ownifyToken) {
    ownifyStore.revokeSessionToken(req.ownifyToken);
  }
  res.json({ ok: true });
});

// GET /api/auth/me
router.get('/me', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  res.json({
    user: ownifyStore.toPublicUser(req.ownifyUser!),
    syncCursor: ownifyStore.getSyncCursor(req.ownifyUser!.id),
    connections: ownifyStore.listConnections(req.ownifyUser!.id),
  });
});

// PATCH /api/auth/preferences
router.patch('/preferences', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const user = ownifyStore.updatePreferences(req.ownifyUser!.id, req.body ?? {});
  res.json({ user });
});
