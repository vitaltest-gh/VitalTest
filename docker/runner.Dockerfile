# Exact base tag matching packages/runner/package.json playwright@1.65.2.
# Verified tag exists on mcr.microsoft.com/v2/playwright/tags/list.
# Upstream v1.65.2 Dockerfile.noble installs Node 26 (Corepack removed in Node 25+).
FROM mcr.microsoft.com/playwright:v1.65.2-noble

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
