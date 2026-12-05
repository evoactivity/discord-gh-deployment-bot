# syntax=docker/dockerfile:1

# Must match the Node version in .prototools and ci.yml, which src/node-version.test.ts checks.
# The digest pins the exact image, so it changes whenever the version does.
FROM node:24.22.3-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS base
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

# The bot runs as its own user, 10001. The image's `node` user is 1000, the ID most Linux servers give their first
# account, and sharing an ID would make the bot and that account the same user to the host.
#
# Docker copies /data's ownership into a new named volume. A bind mount keeps the host folder's ownership instead,
# so on a server that folder must belong to UID 10001.
RUN addgroup -S -g 10001 bot \
	&& adduser -S -D -H -u 10001 -G bot bot \
	&& mkdir /data \
	&& chown bot:bot /data

USER bot

HEALTHCHECK --interval=60s --timeout=10s --start-period=60s --retries=3 \
	CMD ["node", "src/healthcheck.ts"]

CMD ["node", "src/index.ts"]
