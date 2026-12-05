# syntax=docker/dockerfile:1

# Keep this version in step with .prototools. The digest pins the exact image, update both together.
FROM node:24.21.0-alpine@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1 AS base
WORKDIR /app

FROM base AS dependencies
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod --ignore-scripts

FROM base AS runtime
ENV NODE_ENV=production \
	DATABASE_PATH=/data/bot.sqlite
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src

# Docker copies this folder's ownership into a new named volume. A bind mount keeps the host folder's ownership,
# so on a server the folder must belong to UID 1000, the image's `node` user.
RUN mkdir /data && chown node:node /data

USER node

HEALTHCHECK --interval=60s --timeout=10s --start-period=60s --retries=3 \
	CMD ["node", "src/healthcheck.ts"]

CMD ["node", "src/index.ts"]
