import path from 'node:path';
import express, { type Express, type Request, type Response } from 'express';

/**
 * Mount production static file serving and SPA catch-all fallback on `app`.
 *
 * Call this **after** all `/api/*` routes so that API endpoints are never
 * shadowed by the static handler or the SPA fallback.
 *
 * Asset strategy:
 *  - `/assets/*`  — Vite emits content-hashed filenames here.
 *                   Served with `Cache-Control: public, max-age=31536000, immutable`
 *                   so browsers cache them forever (new deploys produce new hashes).
 *  - Everything else in publicDir — `Cache-Control: no-cache` (ETags still work).
 *  - Any GET not matched by `/api/` — returns `index.html` so React Router's
 *    history-API routing works on direct URL access and browser refresh.
 */
export function mountStaticSPA(app: Express, publicDir: string): void {
  // Hashed assets — immutable long-lived cache.
  app.use(
    '/assets',
    express.static(path.join(publicDir, 'assets'), {
      maxAge: '1y',
      immutable: true,
      etag: false,
    }),
  );

  // favicon, manifest, robots.txt, etc. — validate freshness with ETags.
  app.use(express.static(publicDir, { maxAge: '0', etag: true }));

  // SPA catch-all: every GET that wasn't consumed by /api/* or a real file
  // falls through to index.html so client-side routing works correctly.
  app.get(/^(?!\/api).*/, (_req: Request, res: Response) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });
}
