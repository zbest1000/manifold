# Manifold — production image (server + built client, no demo stack).
# For the full local demo stack (broker, OPC UA sim, traffic generator) see
# docker-compose.yml / docker/app/Dockerfile instead.
#
# node:22-slim is Debian (glibc): no musl surprises if a native or optional
# dependency ever lands. As of v1.1.0 the server has no optionalDependencies
# and loads no native addon (native/ is a standalone benchmark crate the
# server never requires — topicStore.js is pure JS), so nothing extra to build.

# ---- Stage 1: build the React client ----------------------------------------
FROM node:22-slim AS client-build
WORKDIR /build/client
# client/package-lock.json exists and is in sync -> npm ci for reproducibility
COPY client/package.json client/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY client/ ./
RUN npm run build

# ---- Stage 2: runtime --------------------------------------------------------
FROM node:22-slim

ENV NODE_ENV=production \
    MANIFOLD_DATA_DIR=/data

# Mirror the repo layout: server at /app/server, client bundle at
# /app/client/dist, so server/index.js's path.join(__dirname, '../client/dist')
# resolves unchanged.
WORKDIR /app/server

# Production dependencies only (lockfile present -> npm ci)
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# Server source, then the built client from stage 1
COPY server/ ./
COPY --from=client-build /build/client/dist /app/client/dist

# Persistent state (connection profiles, history, recordings, OPC UA PKI).
# All stores fall back to <server>/data but honor MANIFOLD_DATA_DIR (set above).
RUN mkdir -p /data && chown node:node /data
VOLUME /data

# tini as PID 1: forwards SIGTERM/SIGINT to Node and reaps zombie processes. Node itself handles
# SIGTERM (graceful shutdown, exit 0) and starts and reaps its own driver processes, but as PID 1
# it would not reap orphans re-parented to it. '-s' (subreaper) keeps it correct when Docker adds
# its own init too (docker run --init, compose init: true).
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/*

# Run as the unprivileged 'node' user shipped with the official image. The app files are owned by
# root, so the app directory is read-only for the server: it writes only to /data (and works with
# a read-only root file system, see service/docker/compose.yml).
USER node

# server/index.js: const PORT = process.env.PORT || 5000
EXPOSE 5000

# /ready (readiness) is registered outside the /api auth middleware, so it answers without a token.
# It is 200 once every store is loaded and the listener is up, and 503 while shutting down.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||5000)+'/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# docker stop sends SIGTERM and waits 10 s by default; Manifold's own bound is
# MANIFOLD_SHUTDOWN_TIMEOUT_MS (10 s). Give it more with docker stop -t 20 / stop_grace_period.
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["node", "index.js"]
