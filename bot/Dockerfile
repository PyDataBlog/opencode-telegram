# syntax=docker/dockerfile:1.7

# Builder MUST match runtime Debian release (Debian 13 Trixie -> cc-debian13) for glibc compatibility
FROM oven/bun:1.4.5-debian AS builder
WORKDIR /build

COPY package.json bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile

COPY tsconfig.json ./
COPY src/ ./src/

RUN bunx tsc --noEmit \
    && mkdir -p /out \
    && bun build src/index.ts \
      --compile \
      --minify \
      --sourcemap \
      --target=bun-linux-x64 \
      --outfile=/out/telegram-bot

# Shell-less distroless runtime (UID 65532:nonroot)
FROM gcr.io/distroless/cc-debian13:nonroot AS runtime
WORKDIR /app

COPY --from=builder --chown=65532:65532 /out/telegram-bot /app/telegram-bot

ENV NODE_ENV=production \
    TMPDIR=/tmp \
    BOT_DB_PATH=/data/bot/bot.db \
    HEALTH_PORT=8080

EXPOSE 8080
USER 65532:65532

ENTRYPOINT ["/app/telegram-bot"]
