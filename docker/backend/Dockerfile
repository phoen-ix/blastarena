# Node 26 (LTS from 2026-10-28). This image has no build toolchain (the only apk is wget), so every
# native module must resolve to a prebuilt binary. isolated-vm needs
# prebuilds/linux-x64/isolated-vm.abi147.musl.node, where abi147 is Node 26's NODE_MODULE_VERSION
# (isolated-vm 7 is the first release that ships it).
# .npmrc (ignore-scripts=true) is copied in, so no install script runs: isolated-vm's prebuild is
# picked by node-gyp-build when the backend loads it, and a Node major it ships none for stops the
# backend at startup. Keep all five Node stages in lockstep (here, Dockerfile.dev, and the two in
# docker/nginx/Dockerfile); they install from one root package-lock.json and drifted apart once
# already. Guarded by backend/tests/utils/nodeVersion.test.ts.
#
# The tag is pinned to an exact patch, not the floating `node:26-alpine`, because the tag also
# decides the npm major: a floating tag would import an npm change silently on a future rebuild.
# Bump this deliberately for Node patches.
FROM node:26.15.1-alpine3.25 AS builder

WORKDIR /app

# Copy workspace config
COPY package.json package-lock.json .npmrc ./
COPY shared/package.json ./shared/
COPY backend/package.json ./backend/

# Install dependencies
# npm ci, not npm install: the lockfile is copied above and must be honoured, or two
# builds of the same commit can ship different transitive dependencies. (audit NPM-CI-1)
RUN npm ci --workspace=shared --workspace=backend

# Copy source (tsconfig.base.json: the strict base every package tsconfig extends)
COPY tsconfig.base.json ./
COPY shared/ ./shared/
COPY backend/ ./backend/

# Build shared first, then backend
RUN npm run build --workspace=shared && npm run build --workspace=backend

FROM node:26.15.1-alpine3.25

WORKDIR /app

RUN apk add --no-cache wget

COPY package.json package-lock.json .npmrc ./
COPY shared/package.json ./shared/
COPY backend/package.json ./backend/

# npm is not needed at run time; its bundled tar has open advisories (GHSA-7c32-79xj-j3jp, 2027-01-01).
RUN npm ci --workspace=shared --workspace=backend --omit=dev \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

COPY --from=builder /app/shared/dist ./shared/dist
COPY shared/package.json ./shared/
COPY --from=builder /app/backend/dist ./backend/dist
COPY backend/src/db/migrations ./backend/src/db/migrations
# The built-in bot AI's source, served by the admin "Download" button (services/botai.ts).
COPY backend/src/game/BotAI.ts ./backend/src/game/BotAI.ts
COPY --from=builder /app/backend/locales ./backend/locales
COPY docs/ ./docs/

COPY docker/backend/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# Drop root. This process executes untrusted, admin-uploaded bot and enemy AI (in isolated-vm
# isolates) and writes to five bind-mounted host directories; running it as uid 0 removed the
# second layer of defence behind the isolate boundary and left root-owned files on the host.
# The node:26.15.1-alpine3.25 image already provides the `node` user (uid 1000). (audit CONTAINER-ROOT-1)
# Only those five directories belong to `node`; the code, node_modules, locales and docs stay
# root-owned and read-only to the process. (In the stack the bind mounts replace these dirs, so
# their host side must be uid 1000 too: see README.)
RUN mkdir -p /app/gamelogs /app/simulations /app/replays /app/ai /app/enemy-ai \
    && chown node:node /app/gamelogs /app/simulations /app/replays /app/ai /app/enemy-ai
USER node

EXPOSE 3000

ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "backend/dist/index.js"]
