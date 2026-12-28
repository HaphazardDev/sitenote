# Minimal standalone SiteNote server image (Node 22+ built-in SQLite, zero native builds)
FROM node:22-alpine AS builder
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml tsconfig.json tsconfig.widget.json vite.config.ts ./
RUN pnpm install --frozen-lockfile
COPY src ./src
RUN pnpm build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4747
ENV SITENOTE_HOST=0.0.0.0
ENV SITENOTE_STORAGE=sqlite
ENV SITENOTE_DATA_PATH=/data/comments.db
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/dist ./dist
VOLUME ["/data"]
EXPOSE 4747
CMD ["node", "dist/server/bin.js"]
