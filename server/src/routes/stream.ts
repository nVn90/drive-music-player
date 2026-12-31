import express, { type Request, type Response } from "express";
import { getProvider } from "../providers/index.js";
import { normalizeAudioMime } from "../providers/audioFormats.js";
import * as store from "../db/memoryStore.js";
import { readChunk, writeChunk } from "../cache/audioChunkCache.js";

export const router = express.Router();

// Server-side disk caching is OFF by default so the VPS stays stateless and
// never fills disk space — audio is cached on the user's own device instead.
// Set ENABLE_SERVER_AUDIO_CACHE=true only if you explicitly want disk chunks.
const SERVER_DISK_CACHE_ENABLED =
  process.env.ENABLE_SERVER_AUDIO_CACHE === "true";

// GET /api/sources/:sourceId/stream/:trackId
// The browser's <audio> tag sends Range headers when the user scrubs the
// seek bar. We forward that Range to whichever provider owns the file and
// pipe the (possibly partial) response straight back, so seeking feels
// native no matter where the song actually lives.
router.get(
  "/:sourceId/stream/:trackId",
  async (req: Request, res: Response) => {
    try {
      const source = store.getSource(req.params["sourceId"] as string);
      const track = store.findTrack(
        req.params["sourceId"] as string,
        req.params["trackId"] as string,
      );
      const provider = getProvider(source.provider);

      const fileRef = { ...track, ...source }; // carries refreshToken / shareUrl / driveId as needed
      let range = req.headers.range ?? "bytes=0-";
      const suffixMatch = /^bytes=-(\d+)$/i.exec(range.trim());
      if (suffixMatch && track.size > 0) {
        const suffixLen = Number(suffixMatch[1]);
        const start = Math.max(0, track.size - suffixLen);
        range = `bytes=${start}-${track.size - 1}`;
      }
      const cacheKey = `${source.url ?? source.shareUrl ?? source.folderId ?? source.id}:${track.providerFileId}:${range}`;
      const cachedChunk =
        !SERVER_DISK_CACHE_ENABLED || (suffixMatch && track.size <= 0)
          ? null
          : await readChunk(cacheKey);
      const resolvedMime = normalizeAudioMime(track.name, track.mimeType);

      if (cachedChunk) {
        const rangeStart = Number(/^bytes=(\d+)-/.exec(range)?.[1] ?? 0);
        const rangeEnd = rangeStart + cachedChunk.length - 1;
        res.status(206);
        res.set("Content-Type", resolvedMime);
        res.set("Content-Length", String(cachedChunk.length));
        res.set(
          "Content-Range",
          `bytes ${rangeStart}-${rangeEnd}/${track.size || "*"}`,
        );
        res.set("Accept-Ranges", "bytes");
        res.set("Access-Control-Allow-Origin", "*");
        res.set(
          "Access-Control-Expose-Headers",
          "Content-Length, Content-Range, Accept-Ranges, Content-Type",
        );
        res.end(cachedChunk);
        return;
      }

      const result = await provider.streamFile(fileRef, req.headers.range);

      res.status(result.statusCode);
      res.set(
        "Content-Type",
        normalizeAudioMime(track.name, result.contentType || track.mimeType),
      );
      res.set("Accept-Ranges", "bytes");
      res.set("Access-Control-Allow-Origin", "*");
      res.set(
        "Access-Control-Expose-Headers",
        "Content-Length, Content-Range, Accept-Ranges, Content-Type",
      );
      if (result.contentLength !== undefined && result.contentLength !== null) {
        res.set("Content-Length", String(result.contentLength));
      }
      Object.entries(result.headers ?? {}).forEach(
        ([k, v]) => v && res.set(k, v),
      );

      const shouldCache =
        SERVER_DISK_CACHE_ENABLED &&
        !(suffixMatch && track.size <= 0) &&
        result.statusCode === 206 &&
        Number(result.contentLength) >= 64 * 1024 &&
        Number(result.contentLength) <= 1024 * 1024;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const stream = result.stream as any;
      if (shouldCache) {
        const chunks: Buffer[] = [];
        stream.on("data", (chunk: Buffer) => chunks.push(chunk));
        stream.on("end", () => writeChunk(cacheKey, Buffer.concat(chunks)));
      }
      stream.pipe(res);
      stream.on("error", (err: Error) => {
        console.error("Stream error:", err.message);
        if (!res.headersSent) res.status(502).end();
      });
    } catch (err: unknown) {
      const error = err as Error & {
        code?: string;
        folderId?: string;
        response?: { status?: number; data?: { error?: { message?: string } } };
      };
      if (error.code === "NEEDS_AUTH") {
        return res
          .status(401)
          .json({
            error: error.message,
            code: "NEEDS_AUTH",
            folderId: error.folderId,
          });
      }
      const upstreamStatus = error.code ?? error.response?.status;
      const upstreamBody =
        typeof error.response?.data === "string"
          ? (error.response.data as string)
          : "";
      const googleBlocked =
        upstreamStatus === 403 && /automated queries|sorry/i.test(upstreamBody);
      console.error("Audio stream failed", {
        sourceId: req.params.sourceId,
        trackId: req.params.trackId,
        range: req.headers.range ?? null,
        status: upstreamStatus ?? null,
        message: error.message,
        providerMessage: error.response?.data?.error?.message ?? null,
      });
      const providerMessage = googleBlocked
        ? "Google blocked this media download as automated traffic. Use the Google OAuth sign-in flow and verify the Drive API project quota, then retry."
        : error.response?.data?.error?.message;
      res.status(upstreamStatus === 404 ? 404 : 502).json({
        error:
          providerMessage ??
          error.message ??
          "Audio provider failed while opening the stream.",
        providerStatus: upstreamStatus ?? undefined,
      });
    }
  },
);
