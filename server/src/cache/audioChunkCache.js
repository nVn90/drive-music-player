import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const CACHE_DIR = path.resolve(process.env.AUDIO_CACHE_DIR || '.cache/audio');
const MAX_CACHE_BYTES = Number(process.env.AUDIO_CACHE_MAX_MB || 250) * 1024 * 1024;

function cachePath(key) {
  const digest = crypto.createHash('sha256').update(key).digest('hex');
  return path.join(CACHE_DIR, `${digest}.chunk`);
}

export async function readChunk(key) {
  const filePath = cachePath(key);
  try {
    const data = await fs.readFile(filePath);
    await fs.utimes(filePath, new Date(), new Date());
    return data;
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Audio cache read failed:', error.message);
    return null;
  }
}

export async function writeChunk(key, data) {
  await fs.mkdir(CACHE_DIR, { recursive: true });
  const filePath = cachePath(key);
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(temporaryPath, data);
    await fs.rename(temporaryPath, filePath);
    await trimCache();
  } catch (error) {
    await fs.rm(temporaryPath, { force: true });
    console.warn('Audio cache write failed:', error.message);
  }
}

async function trimCache() {
  const entries = await fs.readdir(CACHE_DIR, { withFileTypes: true });
  const files = await Promise.all(entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.chunk'))
    .map(async (entry) => {
      const filePath = path.join(CACHE_DIR, entry.name);
      const stats = await fs.stat(filePath);
      return { filePath, size: stats.size, accessedAt: stats.atimeMs };
    }));
  let total = files.reduce((sum, file) => sum + file.size, 0);
  if (total <= MAX_CACHE_BYTES) return;
  files.sort((a, b) => a.accessedAt - b.accessedAt);
  for (const file of files) {
    await fs.rm(file.filePath, { force: true });
    total -= file.size;
    if (total <= MAX_CACHE_BYTES) break;
  }
}