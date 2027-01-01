import type { NextFunction, Request, Response } from 'express';
import { ownifyStore, type Device, type User, type UserSession } from '../db/ownifyStore.js';

export interface AuthenticatedRequest extends Request {
  ownifyUser?: User;
  ownifySession?: UserSession;
  ownifyToken?: string;
  ownifyDevice?: Device;
}

export function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) {
    const token = header.slice(7).trim();
    return token || null;
  }
  return null;
}

export function optionalAuth(req: AuthenticatedRequest, _res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  if (token) {
    const auth = ownifyStore.authenticateSessionToken(token);
    if (auth) {
      req.ownifyUser = auth.user;
      req.ownifySession = auth.session;
      req.ownifyToken = token;
    }
  }
  next();
}

export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  if (!token) {
    res.status(401).json({ error: 'Authentication required. Please sign in to Ownify.' });
    return;
  }
  const auth = ownifyStore.authenticateSessionToken(token);
  if (!auth) {
    res.status(401).json({ error: 'Session expired or invalid. Please sign in again.' });
    return;
  }
  req.ownifyUser = auth.user;
  req.ownifySession = auth.session;
  req.ownifyToken = token;
  next();
}

export function requireDeviceAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): void {
  const header = req.headers['x-ownify-device-token'];
  const token = (typeof header === 'string' ? header.trim() : null) ?? extractBearerToken(req);
  if (!token) {
    res.status(401).json({ error: 'Device authentication token required.' });
    return;
  }
  const device = ownifyStore.authenticateDeviceToken(token);
  if (!device) {
    res.status(401).json({ error: 'Device token is invalid or has been revoked.' });
    return;
  }
  req.ownifyDevice = device;
  next();
}

// ── Lightweight sliding-window rate limiter ──────────────────────────────────

export function createRateLimiter(options: {
  windowMs: number;
  maxRequests: number;
  message?: string;
}) {
  const hits = new Map<string, number[]>();

  return (req: Request, res: Response, next: NextFunction): void => {
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const cutoff = now - options.windowMs;

    const bucket = (hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (bucket.length >= options.maxRequests) {
      res.set('Retry-After', String(Math.ceil(options.windowMs / 1000)));
      res.status(429).json({
        error: options.message ?? 'Too many requests. Please wait a moment and try again.',
      });
      return;
    }

    bucket.push(now);
    hits.set(key, bucket);

    // Opportunistic pruning so map never grows unbounded
    if (hits.size > 5000) {
      for (const [k, vals] of hits.entries()) {
        const fresh = vals.filter((ts) => ts > cutoff);
        if (fresh.length === 0) hits.delete(k);
        else hits.set(k, fresh);
      }
    }

    next();
  };
}
