# services/ingest on the home server. No runtime dependencies yet: Node 22 runs
# the TypeScript sources directly (type stripping), so there is no build step.
# Pinned: update deliberately (and rebuild with --pull).
FROM node:22.24.0-slim

WORKDIR /app
COPY package.json ./
COPY src ./src

ENV NODE_ENV=production \
    OBS_DIR=/data \
    HEALTH_PORT=8080

USER node
VOLUME ["/data"]

HEALTHCHECK --interval=60s --timeout=5s --start-period=90s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.HEALTH_PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "src/main.ts"]
