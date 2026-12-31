# ── Stage 1: Build Client ─────────────────────────────────────────────────────
FROM node:22-alpine AS build-client
WORKDIR /app
# Copy workspace manifests + single authoritative root lockfile
COPY package.json package-lock.json ./
COPY client/package.json ./client/
COPY server/package.json ./server/
# Use `npm install` so Linux/Alpine optional binaries are fetched even when
# package-lock.json was generated on Windows (npm/cli#4828).
RUN npm install --workspace=drive-music-player-client --no-audit --no-fund
# Copy source and build (outputs to /app/server/public due to vite.config.js)
COPY client/ ./client/
ARG VITE_API_URL=/api
ENV VITE_API_URL=${VITE_API_URL}
RUN npm run build --workspace=drive-music-player-client

# ── Stage 2: Build Server ─────────────────────────────────────────────────────
FROM node:22-alpine AS build-server
WORKDIR /app
COPY package.json package-lock.json ./
COPY client/package.json ./client/
COPY server/package.json ./server/
RUN npm install --workspace=drive-music-player-server --no-audit --no-fund
COPY server/tsconfig.json ./server/
COPY server/src/ ./server/src/
RUN npm run build --workspace=drive-music-player-server

# ── Stage 3: Install Production Deps ──────────────────────────────────────────
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY client/package.json ./client/
COPY server/package.json ./server/
RUN npm install --workspace=drive-music-player-server --omit=dev --no-audit --no-fund && mkdir -p /app/server/node_modules
WORKDIR /app/server

# ── Stage 4: Production Image ─────────────────────────────────────────────────
FROM node:22-alpine AS production
# Install dumb-init for proper signal handling (PID 1)
RUN apk add --no-cache dumb-init
WORKDIR /app/server

# Ensure the audio cache directory exists and is writable by the non-root `node` user
RUN mkdir -p /app/server/.cache/audio && chown -R node:node /app/server/.cache

# Drop privileges — run as the built-in `node` user
USER node

# Copy production deps (both hoisted root and workspace-local node_modules)
COPY --chown=node:node --from=deps /app/node_modules /app/node_modules
COPY --chown=node:node --from=deps /app/server/node_modules ./node_modules
# Copy compiled JS from server builder
COPY --chown=node:node --from=build-server /app/server/dist ./dist
# Copy built static client assets
COPY --chown=node:node --from=build-client /app/server/public ./public
# Copy package.json (needed for "type": "module" resolution)
COPY --chown=node:node server/package.json ./

# Audio cache lives on a mounted volume, not inside the image
VOLUME ["/app/server/.cache"]

EXPOSE 3000

# dumb-init ensures SIGTERM is forwarded to Node, enabling graceful shutdown
ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "dist/server.js"]
