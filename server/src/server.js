import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { router as sourcesRouter } from './routes/sources.js';
import { router as streamRouter } from './routes/stream.js';
import { router as authRouter } from './routes/auth.js';
import { listProviderIds } from './providers/index.js';

const app = express();

// Restrict CORS to the configured client origin in production.
// Defaults to localhost dev origin when CLIENT_URL is not set.
const CLIENT_URL = process.env.CLIENT_URL || 'http://localhost:5173';
app.use(cors({
  origin: CLIENT_URL,
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Range'],
  exposedHeaders: ['Content-Length', 'Content-Range', 'Accept-Ranges', 'Content-Type'],
}));

app.use(express.json());

// ── Liveness / health check ─────────────────────────────────────────────────
// Used by Docker health checks and any load balancer probes.
app.get('/healthz', (_req, res) => res.json({ status: 'ok' }));

app.get('/api/providers', (_req, res) => res.json({ providers: listProviderIds() }));
app.use('/api/auth', authRouter);
app.use('/api/sources', sourcesRouter);
app.use('/api/sources', streamRouter); // nested path: /api/sources/:id/stream/:trackId

// ── Graceful shutdown ───────────────────────────────────────────────────────
// Docker sends SIGTERM before forcefully killing the process. We stop
// accepting new connections and let in-flight streaming requests drain.
const port = process.env.PORT || 4000;
const httpServer = app.listen(port, () =>
  console.log(`Music player API listening on :${port} (NODE_ENV=${process.env.NODE_ENV || 'development'})`)
);

function shutdown(signal) {
  console.log(`Received ${signal}. Shutting down gracefully…`);
  httpServer.close(() => {
    console.log('HTTP server closed. Exiting.');
    process.exit(0);
  });
  // Force-exit after 30 s if connections haven't drained
  setTimeout(() => {
    console.error('Graceful shutdown timed out. Forcing exit.');
    process.exit(1);
  }, 30_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

