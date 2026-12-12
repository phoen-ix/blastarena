# Stage 1: Build frontend
#
# Node 26 (LTS from 2026-10-28). Both Node stages in this file must stay in lockstep with the two in
# docker/backend/Dockerfile*: all five install from the same root package-lock.json. This file is
# the half that drifted: it sat on Node 20 while the backend moved to 22, and nothing caught it
# because the Dockerfile tags were the only pin. Guarded by backend/tests/utils/nodeVersion.test.ts.
FROM node:26.15.0-alpine3.25 AS frontend-builder

WORKDIR /app

COPY package.json package-lock.json .npmrc ./
COPY shared/package.json ./shared/
COPY frontend/package.json ./frontend/

RUN npm ci --workspace=shared --workspace=frontend

COPY tsconfig.base.json ./
COPY shared/ ./shared/
COPY frontend/ ./frontend/

# 1 only in the e2e stack (docker-compose.e2e.yml via scripts/e2e.sh): see main.ts.
ARG VITE_E2E_HOOKS=
ENV VITE_E2E_HOOKS=$VITE_E2E_HOOKS
RUN npm run build --workspace=frontend

# Stage 2: Dev frontend (for docker-compose.dev.yml)
FROM node:26.15.0-alpine3.25 AS frontend-dev

WORKDIR /app
RUN chown node:node /app
USER node

COPY --chown=node:node package.json package-lock.json .npmrc ./
COPY --chown=node:node shared/package.json ./shared/
COPY --chown=node:node frontend/package.json ./frontend/

RUN npm ci --workspace=shared --workspace=frontend

# docker-compose.dev.yml mounts anonymous volumes on these two; made here so they start out
# node's (an empty mount point would be root's, and Vite could not write its .vite cache).
RUN mkdir -p frontend/node_modules shared/node_modules

COPY --chown=node:node tsconfig.base.json ./
COPY --chown=node:node shared/ ./shared/
COPY --chown=node:node frontend/ ./frontend/

EXPOSE 5173

# Regenerate public/locales from source before starting Vite (the `predev` hook is bypassed when
# Vite is run directly), so the HTTP-served locale files match the source of truth.
CMD ["sh", "-c", "node frontend/scripts/copy-locales.cjs && npx --workspace=frontend vite --host 0.0.0.0"]

# Stage 3: Dev nginx (proxies to Vite dev server)
FROM nginx:1.31.11-alpine3.24 AS nginx-dev
# nginx's image trails its Alpine 3.24 repository (zlib CVE-2026-4738 on 2026-12-12): the packages are
# upgraded at build. Drop the line once the upstream tag ships them.
RUN apk upgrade --no-cache

COPY docker/nginx/nginx.dev.conf /etc/nginx/nginx.conf
COPY docker/nginx/security-headers.conf /etc/nginx/security-headers.conf
COPY docker/nginx/security-headers-dev.conf /etc/nginx/security-headers-dev.conf
COPY docker/nginx/502.html /usr/share/nginx/html/502.html
COPY docker/nginx/502.js /usr/share/nginx/html/502.js

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]

# Stage 4: Production nginx (default target)
FROM nginx:1.31.11-alpine3.24
# nginx's image trails its Alpine 3.24 repository (zlib CVE-2026-4738 on 2026-12-12): the packages are
# upgraded at build. Drop the line once the upstream tag ships them.
RUN apk upgrade --no-cache

COPY --from=frontend-builder /app/frontend/dist /usr/share/nginx/html
COPY docker/nginx/nginx.conf /etc/nginx/nginx.conf
COPY docker/nginx/security-headers.conf /etc/nginx/security-headers.conf
COPY docker/nginx/502.html /usr/share/nginx/html/502.html
COPY docker/nginx/502.js /usr/share/nginx/html/502.js

# Runs as the image's unprivileged nginx user: it owns the temp dirs under
# /var/cache/nginx, the pid file lives in /tmp (nginx.conf), and Docker lets a
# non-root process bind port 80 in a container (ip_unprivileged_port_start=0).
RUN chown -R nginx:nginx /var/cache/nginx
USER nginx

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
