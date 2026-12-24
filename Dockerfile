# Obscura, self-hosted: one container serving the API and the web console.
#
# The whole product is premised on not trusting a large provider with your data. "Trust *our*
# server instead" is not a coherent alternative, so self-hosting has to be a first-class path
# rather than a paragraph in a README. This image is the entire deployment: no reverse proxy to
# configure, no CORS to get right between two origins, no database server to run.
#
#   docker build -t obscura .
#   docker run -p 127.0.0.1:8787:8787 -v obscura-data:/data -e OBSCURA_ORIGIN=http://localhost:8787 obscura
#
# What it does NOT do, deliberately: terminate TLS. Put it behind a proxy that does (Caddy,
# Traefik, a cloud load balancer) and set OBSCURA_BEHIND_TLS=1 and OBSCURA_TRUST_PROXY=1. Baking a
# TLS terminator into the image would mean shipping certificate management nobody asked for.

# ── Console ───────────────────────────────────────────────────────────────────
FROM node:26-alpine AS console

WORKDIR /src

# Manifests first: this layer only invalidates when dependencies change, so an edit to source code
# does not re-run `npm ci`.
COPY package.json package-lock.json ./
COPY packages/crypto-core/package.json packages/crypto-core/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci

COPY packages packages
COPY apps/web apps/web
RUN npm run build -w @obscura/crypto-core \
 && npm run build -w @obscura/web

# ── Server dependencies ───────────────────────────────────────────────────────
# Installed on their own, so that the compiler and the bundler stay out of what runs.
FROM node:26-alpine AS server

WORKDIR /src

COPY package.json package-lock.json ./
COPY packages/crypto-core/package.json packages/crypto-core/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --omit=dev -w @obscura/server

# ── Runtime ───────────────────────────────────────────────────────────────────
FROM node:26-alpine AS runtime

# dumb-init so signals reach node directly. Without it node runs as PID 1, where the default SIGTERM
# handler does not exist, and the graceful shutdown in src/index.ts never runs — every deploy would
# sever in-flight requests.
RUN apk add --no-cache dumb-init

ENV NODE_ENV=production \
    PORT=8787 \
    OBSCURA_DB=/data/obscura.sqlite \
    OBSCURA_STATIC_DIR=/app/web \
    OBSCURA_LOG_LEVEL=info

WORKDIR /app

COPY --from=server /src/node_modules ./node_modules
COPY package.json ./
COPY apps/server/package.json ./apps/server/
COPY apps/server/src ./apps/server/src
COPY --from=console /src/apps/web/dist ./web

# The database lives on a volume. Everything else belongs to root and is read-only for the server.
RUN mkdir -p /data && chown node:node /data

# Never root. The server needs no privileged port and no host access beyond its own data directory.
USER node

EXPOSE 8787

# Readiness rather than liveness: this reports unhealthy when the database cannot be read or written,
# which is the state where the container should stop receiving traffic.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/v1/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "apps/server/src/index.ts"]
