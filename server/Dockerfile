# ── Stage 1: Build Client ─────────────────────────────────────────────────────
FROM node:22-alpine AS build-client
WORKDIR /app/client
# Copy package files and install
COPY client/package*.json ./
RUN npm ci
# Copy source and build (outputs to ../server/public due to vite.config.js)
COPY client/ ./
RUN npm run build

# ── Stage 2: Build Server ─────────────────────────────────────────────────────
FROM node:22-alpine AS build-server
WORKDIR /app/server
# Copy package files and install ALL deps (including devDeps for tsc)
COPY server/package*.json ./
RUN npm ci
# Copy source and compile
COPY server/tsconfig.json ./
COPY server/src/ ./src/
RUN npm run build

# ── Stage 3: Install Production Deps ──────────────────────────────────────────
FROM node:22-alpine AS deps
WORKDIR /app/server
COPY server/package*.json ./
RUN npm ci --omit=dev

# ── Stage 4: Production Image ─────────────────────────────────────────────────
FROM node:22-alpine AS production
# Install dumb-init for proper signal handling (PID 1)
RUN apk add --no-cache dumb-init
WORKDIR /app/server

# Ensure the audio cache directory exists and is writable by the non-root `node` user
RUN mkdir -p /app/server/.cache/audio && chown -R node:node /app/server/.cache

# Drop privileges — run as the built-in `node` user
USER node

# Copy production deps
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
