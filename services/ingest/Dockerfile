# services/ingest on the home server. Build context: the repo root (compose.yaml
# sets it). No runtime dependencies beyond the workspace's own TypeScript
# packages: Node 22 runs the sources directly (type stripping), so there is no
# build step. The image keeps the repo layout, so the network file sits where
# src/main.ts looks for it. Pinned: update deliberately (and rebuild with --pull).
FROM node:22.24.0-slim

WORKDIR /app
COPY packages/geo/package.json packages/geo/
COPY packages/geo/src packages/geo/src
COPY packages/engine/package.json packages/engine/
COPY packages/engine/src packages/engine/src
COPY apps/web/public/geo/network.v1.json apps/web/public/geo/
COPY services/ingest/package.json services/ingest/
COPY services/ingest/src services/ingest/src
# Workspace links, as pnpm would make them (Node strips types only outside
# node_modules, and resolves these links to their real paths).
RUN mkdir -p node_modules/@hum \
 && ln -s ../../packages/engine node_modules/@hum/engine \
 && ln -s ../../packages/geo node_modules/@hum/geo

ENV NODE_ENV=production \
    OBS_DIR=/data \
    HEALTH_PORT=8080

USER node
VOLUME ["/data"]
WORKDIR /app/services/ingest

HEALTHCHECK --interval=60s --timeout=5s --start-period=90s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.HEALTH_PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "src/main.ts"]
