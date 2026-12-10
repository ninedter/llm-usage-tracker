# Runtime for the LLM Usage Tracker — runs the Next.js standalone
# server. See docs/superpowers/specs/2026-07-13-docker-deployment-design.md

# --- Builder ---
FROM node:22-bookworm-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
# npm silently skips optional deps on fetch errors, but the native SWC binding
# is required for turbopack builds (WASM fallback can't build) — fail fast here
# rather than flakily at next build
RUN npm ci && node -e "require.resolve('@next/swc-linux-' + process.arch + '-gnu')"

COPY . .
RUN npm run build

# --- Runner ---
FROM node:22-bookworm-slim AS runner
RUN node -e "if (typeof require('node:zlib').createZstdDecompress !== 'function') process.exit(1)"
WORKDIR /app

ENV NODE_ENV=production \
    HOSTNAME=0.0.0.0 \
    PORT=3000 \
    LLM_DATA_DIR=/data \
    TZ=Asia/Phnom_Penh \
    CODEX_HOME=/codex \
    CLAUDE_PROJECTS_DIR=/claude-projects \
    GROK_BOT_CACHE_DIR=/grok-cache

# postbuild already copied .next/static and public into standalone
COPY --from=builder --chown=node:node /app/.next/standalone ./

RUN mkdir -p /data && chown node:node /data

USER node
EXPOSE 3000

# Liveness only — /api/live does no provider I/O, so this never hammers SaaS APIs
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
