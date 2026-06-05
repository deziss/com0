# Base image with pnpm
FROM node:22 AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
ENV CI=true
RUN corepack enable && corepack prepare pnpm@10.17.0 --activate
RUN pnpm add -g turbo@2.3.3
# Important stability configs
RUN pnpm config set fetch-retries 10 && \
    pnpm config set fetch-retry-factor 2 && \
    pnpm config set fetch-retry-mintimeout 20000 && \
    pnpm config set fetch-retry-maxtimeout 120000 && \
    pnpm config set network-timeout 600000 && \
    pnpm config set child-concurrency 2 && \
    pnpm config set confirmModulesPurge false

# Stage 1: Prune the workspace
FROM base AS pruner
ARG APP_NAME
WORKDIR /app
COPY . .
RUN turbo prune @com0/${APP_NAME} --docker

# Stage 2: Install dependencies and build
FROM base AS builder
ARG APP_NAME
WORKDIR /app

# Copy pruned workspace
COPY --from=pruner /app/out/json/ .
COPY --from=pruner /app/out/pnpm-lock.yaml ./pnpm-lock.yaml
RUN pnpm install --no-frozen-lockfile

# Copy source code
COPY --from=pruner /app/out/full/ .
COPY turbo.json turbo.json
COPY tsconfig.base.json tsconfig.base.json
COPY biome.json biome.json

RUN --mount=type=cache,target=/root/.cache/prisma \
    --mount=type=cache,target=/root/.local/share/pnpm/store \
    if [ -d "packages/prisma" ]; then \
      pnpm turbo run build --filter=@com0/prisma && \
      for i in 1 2 3 4 5; do \
        echo "Attempting prisma generate (attempt $$i)..." && \
        DATABASE_URL="postgresql://postgres:postgres@localhost:5432/com0" pnpm --filter @com0/prisma exec prisma generate --schema=schema.prisma && break || \
        (echo "Prisma generate failed, retrying in 5s..." && sleep 5); \
      done; \
    fi

# Build the app
RUN pnpm turbo run build --filter=@com0/${APP_NAME}

# Stage 3: Runner
FROM node:22-slim AS runner
RUN apt-get update -y && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*
ARG APP_NAME
RUN addgroup --system --gid 1001 nodejs && adduser --system --uid 1001 nodejs
RUN mkdir -p /app && chown nodejs:nodejs /app
WORKDIR /app
COPY --from=builder --chown=nodejs:nodejs /app .
RUN corepack enable
ENV HOME=/app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
USER nodejs

ENV NODE_ENV=production
ENV APP_NAME_ENV=${APP_NAME}

CMD if [ "$APP_NAME_ENV" = "dashboard" ]; then \
      pnpm --filter @com0/dashboard start; \
    else \
      node services/${APP_NAME_ENV}/dist/main.js; \
    fi
