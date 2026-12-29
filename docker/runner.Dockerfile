# Pinned Node 24 LTS stage (released 2026-12-09) to match .nvmrc;
# Debian Bookworm glibc (2.36) is compatible with Ubuntu Noble glibc (2.39).
# Index digest verified via `docker buildx imagetools inspect` (linux/amd64: sha256:1e2a191da7ef812346099744c3eabe9206ad21fdde53e9c2f5d2eaa76aeb60e0).
FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS node24

# Exact base tag matching packages/runner/package.json playwright@1.65.2.
# Verified tag exists on mcr.microsoft.com/v2/playwright/tags/list.
# Upstream v1.65.2 Dockerfile.noble ships Node 26; override it with Node 24.24.0.
# Index digest verified via `docker buildx imagetools inspect` (linux/amd64: sha256:3f936b2fe433744e8e63bb238a2659b9eb1fdd201d7aa65e4c43f2a84726f97c).
FROM mcr.microsoft.com/playwright:v1.65.2-noble@sha256:d25b33f3d4d72b7cdc149823ebe8ced8df5d9cd2ceb543cfc92e1bfac071d2e5

COPY --from=node24 /usr/local/bin/node /usr/local/bin/node
COPY --from=node24 /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -sf /usr/local/bin/node /usr/bin/node \
  && ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -sf /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
  && rm -f /usr/bin/npm /usr/bin/npx \
  && node -v && npm -v

RUN apt-get update \
  && apt-get install -y --no-install-recommends iproute2 ffmpeg \
  && rm -rf /var/lib/apt/lists/*

# Match root package.json "packageManager": "pnpm@12.27.0".
RUN npm install -g pnpm@12.27.0

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/presets/package.json packages/presets/package.json
COPY packages/runner/package.json packages/runner/package.json

RUN pnpm install --frozen-lockfile

COPY packages ./packages
COPY fixtures ./fixtures

# No build step: @vitaltest/presets exports ./src/index.ts and vitaltest runs via tsx.
# Always launch with --init and --ipc=host (Chromium /dev/shm) and --cap-add=NET_ADMIN for netem.
ENTRYPOINT ["node", "packages/runner/bin/vitaltest.mjs"]
