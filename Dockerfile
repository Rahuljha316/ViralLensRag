# syntax=docker/dockerfile:1
# Images for the full Docker Compose stack (docker-compose.yml). Two targets:
#   api  - the Express API, the background worker, the one-shot migration job and the offline
#          mock providers (one image, different commands; TypeScript runs through tsx, exactly
#          as `pnpm dev` runs it).
#   web  - the Next.js app, built with `next build` and served with `next start`.
# No secrets are used at build time: .env is excluded by .dockerignore, and provider keys and
# database passwords reach the containers only as runtime environment variables.

ARG NODE_IMAGE=node:24.24.0-bookworm-slim

FROM ${NODE_IMAGE} AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    CI=true \
    NEXT_TELEMETRY_DISABLED=1
RUN npm install --global pnpm@10.34.10 && npm cache clean --force \
 && pnpm config set store-dir /pnpm/store
WORKDIR /app
# Every workspace manifest, so the frozen lockfile matches; each target installs only its part.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/

# --- API / worker / migrations -------------------------------------------------------------
FROM base AS api
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter @app/api...
COPY packages/shared packages/shared
COPY apps/api apps/api
# Mount point of the shared uploads volume, owned by the unprivileged user so a fresh named
# volume inherits the ownership.
RUN mkdir -p /data/storage && chown node:node /data/storage
USER node
WORKDIR /app/apps/api
# Overridden per service in docker-compose.yml (worker, migrate, mock-providers).
CMD ["node", "--import", "tsx", "src/server.ts"]

# --- Web -----------------------------------------------------------------------------------
FROM base AS web-build
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter @app/web...
COPY packages/shared packages/shared
COPY apps/web apps/web
# The /api/* rewrite target is fixed into the build's routes manifest. It names the API service
# on the Compose network; it is not a secret.
ARG API_URL=http://api:4000
ENV API_URL=${API_URL}
RUN pnpm --filter @app/web build

FROM base AS web
COPY --from=web-build /app /app
RUN chown -R node:node /app/apps/web/.next
USER node
WORKDIR /app/apps/web
ENV NODE_ENV=production
CMD ["node", "node_modules/next/dist/bin/next", "start", "--hostname", "0.0.0.0", "--port", "3000"]
