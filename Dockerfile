# Minimal standalone SiteNote server image (Node 26 built-in SQLite, non-root runtime)
FROM node:26-alpine AS builder
WORKDIR /app
RUN npm install -g pnpm@12.31.0
COPY package.json pnpm-lock.yaml tsconfig.json tsconfig.widget.json vite.config.ts ./
RUN pnpm install --frozen-lockfile
COPY src ./src
RUN pnpm build

FROM node:26-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4747
ENV SITENOTE_HOST=0.0.0.0
ENV SITENOTE_STORAGE=sqlite
ENV SITENOTE_DATA_PATH=/data/comments.db
# For internet-facing deployments, configure SITENOTE_HMAC_SECRET + SITENOTE_REQUIRE_AUTH=true
# (and SITENOTE_REQUIRE_AUTH_FOR_READS=true / SITENOTE_ENFORCE_OWNERSHIP=true as needed).
RUN mkdir -p /data && chown -R node:node /data /app
COPY --from=builder --chown=node:node /app/package.json ./package.json
COPY --from=builder --chown=node:node /app/dist ./dist
USER node
VOLUME ["/data"]
EXPOSE 4747
CMD ["node", "dist/server/bin.js"]
