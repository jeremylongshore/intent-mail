# DuckDB Neo 1.4.4 publishes glibc binaries; use Debian rather than musl/Alpine.
FROM node:22.23.1-bookworm-slim AS builder
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ pkg-config libsecret-1-dev && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json tsconfig.json .npmrc ./
RUN npm ci
COPY src/ ./src/
RUN npm run build
# Preserve the native modules built above; pruning does not need install hooks.
RUN npm prune --omit=dev --ignore-scripts

FROM node:22.23.1-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends libsecret-1-0 util-linux && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json .npmrc ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
USER node
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD test -f dist/index.js || exit 1
CMD ["node", "dist/index.js"]
