# Minimal standalone SiteNote server image (Node 26 built-in SQLite, zero native builds)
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
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/dist ./dist
VOLUME ["/data"]
EXPOSE 4747
CMD ["node", "dist/server/bin.js"]
