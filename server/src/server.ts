import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import cors from "cors";
import compression from "compression";
import helmet from "helmet";
import morgan from "morgan";
import { router as sourcesRouter } from "./routes/sources.js";
import { router as streamRouter } from "./routes/stream.js";
import { router as authRouter } from "./routes/auth.js";
import { router as metadataRouter } from "./routes/metadata.js";
import { router as ownifyAuthRouter } from "./routes/ownifyAuth.js";
import { router as devicesRouter } from "./routes/devices.js";
import { libraryRouter, sourcesManageRouter } from "./routes/library.js";
import { router as playbackRouter } from "./routes/playback.js";
import { playlistsRouter, favouritesRouter } from "./routes/playlists.js";
import { router as syncRouter } from "./routes/sync.js";
import { signalingHub } from "./realtime/signalingHub.js";
import { ownifyStore } from "./db/ownifyStore.js";
import { listProviderIds } from "./providers/index.js";
import { mountStaticSPA } from "./middleware/static.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IS_PROD = process.env.NODE_ENV === "production";

const app = express();

// ── Security headers ──────────────────────────────────────────────────────────
// helmet() sets sensible defaults (X-Frame-Options, HSTS, X-Content-Type, etc.).
// CSP is tuned to allow the Google Drive Picker, audio blob: URLs, FA/Google Fonts.
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'", "https://apis.google.com"],
        frameSrc: ["https://drive.google.com", "https://docs.google.com"],
        mediaSrc: ["'self'", "blob:"],
        connectSrc: [
          "'self'",
          "blob:",
          "ws:",
          "wss:",
          "https://www.googleapis.com",
          "https://accounts.google.com",
        ],
        imgSrc: ["'self'", "data:", "blob:", "https:"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        fontSrc: ["'self'", "data:", "https://fonts.gstatic.com"],
        workerSrc: ["'self'", "blob:"],
      },
    },
  }),
);

// ── Compression ───────────────────────────────────────────────────────────────
// Gzip API JSON and static text assets. Skip audio streams — they're already
// binary and compressing them wastes CPU without saving bandwidth.
app.use(
  compression({
    filter: (req, res) => {
      if (req.path.includes("/stream/")) return false;
      return compression.filter(req, res);
    },
  }),
);

// ── Request logging ───────────────────────────────────────────────────────────
// 'combined' in production (Apache-style, good for log aggregators).
// 'dev' in development (coloured, concise).
app.use(morgan(IS_PROD ? "combined" : "dev"));

// ── CORS ──────────────────────────────────────────────────────────────────────
// In production the server serves the SPA itself, and installed Ownify Desktop
// apps (Tauri 2 WebView) call the API from `http(s)://tauri.localhost` / `tauri://localhost`.
const CLIENT_URL = process.env.CLIENT_URL;
const ALLOWED_ORIGINS = new Set(
  [
    CLIENT_URL ?? "http://localhost:5173",
    "http://tauri.localhost",
    "https://tauri.localhost",
    "tauri://localhost",
  ].filter(Boolean),
);
app.use(
  cors({
    origin: (origin, callback) => {
      // Allow same-origin / server-to-server requests (no Origin header)
      // and any explicitly allowed web or Ownify Desktop origin.
      if (!origin || ALLOWED_ORIGINS.has(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Range", "Authorization", "X-Ownify-Device-Token"],
    exposedHeaders: [
      "Content-Length",
      "Content-Range",
      "Accept-Ranges",
      "Content-Type",
    ],
  }),
);

app.use(express.json({ limit: '2mb' }));

// ── Liveness / health check ───────────────────────────────────────────────────
app.get("/healthz", (_req, res) => res.json({ status: "ok" }));

// ── API routes ────────────────────────────────────────────────────────────────
app.get("/api/providers", (_req, res) =>
  res.json({ providers: listProviderIds() }),
);
app.use("/api/auth", ownifyAuthRouter);
app.use("/api/auth", authRouter);
app.use("/api/devices", devicesRouter);
app.use("/api/library/sources", sourcesManageRouter);
app.use("/api/library", libraryRouter);
app.use("/api/playback", playbackRouter);
app.use("/api/playlists", playlistsRouter);
app.use("/api/favourites", favouritesRouter);
app.use("/api/sync", syncRouter);
app.use("/api/sources", sourcesRouter);
app.use("/api/sources", metadataRouter);
app.use("/api/sources", streamRouter); // nested: /api/sources/:id/stream/:trackId

// ── Static SPA ────────────────────────────────────────────────────────────────
// In production the server owns the frontend. Vite outputs to server/public/,
// so __dirname/../public resolves correctly from both src/ (tsx) and dist/ (node).
if (IS_PROD) {
  const publicDir = path.resolve(__dirname, "..", "public");
  mountStaticSPA(app, publicDir);
}

// ── Server start ──────────────────────────────────────────────────────────────
// Default port 3000 (production single-server). Dev keeps 4000 so the Vite
// proxy config doesn't need to change.
const port = Number(process.env.PORT ?? (IS_PROD ? 3000 : 4000));
const httpServer = app.listen(port, () =>
  console.log(
    `[ownify] listening on :${port}  NODE_ENV=${process.env.NODE_ENV ?? "development"}`,
  ),
);
signalingHub.attach(httpServer);

// ── Graceful shutdown ─────────────────────────────────────────────────────────
// Docker / PM2 send SIGTERM. Stop accepting new connections and let in-flight
// streaming requests drain. Force-exit after 30 s if they haven't.
function shutdown(signal: string): void {
  console.log(`Received ${signal}. Shutting down gracefully…`);
  ownifyStore.flushToDisk();
  httpServer.close(() => {
    console.log("HTTP server closed. Exiting.");
    process.exit(0);
  });
  // Node ≥ 18.2 — tear down keep-alive connections so close() resolves promptly.
  if (
    typeof (
      httpServer as typeof httpServer & { closeAllConnections?: () => void }
    ).closeAllConnections === "function"
  ) {
    (
      httpServer as typeof httpServer & { closeAllConnections: () => void }
    ).closeAllConnections();
  }
  setTimeout(() => {
    console.error("Graceful shutdown timed out. Forcing exit.");
    process.exit(1);
  }, 30_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
