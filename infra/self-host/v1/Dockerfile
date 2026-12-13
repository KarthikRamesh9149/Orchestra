FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY .npmrc ./
COPY scripts/desktop/tooling-glob ./scripts/desktop/tooling-glob
COPY prisma ./prisma
COPY scripts/ops/ensure-prisma-client-link.mjs ./scripts/ops/ensure-prisma-client-link.mjs
RUN npm ci --include=dev
COPY src ./src
COPY infra/self-host/v1/tsconfig.build.json ./tsconfig.build.json
RUN npx prisma generate && node --max-old-space-size=1536 node_modules/typescript/bin/tsc -p tsconfig.build.json
COPY apps/beta-web/package.json apps/beta-web/package-lock.json ./apps/beta-web/
COPY apps/beta-web/.npmrc ./apps/beta-web/
RUN npm --prefix apps/beta-web ci --include=dev
COPY apps/beta-web/src ./apps/beta-web/src
COPY apps/desktop/assets/orchestra-logo.png ./apps/desktop/assets/orchestra-logo.png
COPY scripts/desktop/build-notices.mjs ./scripts/desktop/build-notices.mjs
COPY apps/beta-web/index.html apps/beta-web/vite.config.ts apps/beta-web/tsconfig.json apps/beta-web/tsconfig.app.json apps/beta-web/tailwind.config.ts apps/beta-web/postcss.config.js ./apps/beta-web/
RUN npm --prefix apps/beta-web run build

FROM build AS migrations
COPY infra/self-host/v1/entry.mjs ./self-host-entry.mjs
ENTRYPOINT ["node","/app/self-host-entry.mjs"]
CMD ["migrate"]

FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
RUN npm prune --omit=dev --ignore-scripts --install-links
COPY --from=build /app/dist ./dist
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/apps/beta-web/dist ./apps/beta-web/dist
COPY apps/beta-web/server.mjs apps/beta-web/proxy.mjs ./apps/beta-web/
COPY infra/self-host/v1/entry.mjs ./self-host-entry.mjs
COPY infra/self-host/v1/bootstrap.mjs ./self-host-bootstrap.mjs
# A private checkout can supply 0600 source files and 0700 migration
# directories. The runtime user only needs read access to these public files.
RUN chmod 0644 package.json package-lock.json self-host-entry.mjs self-host-bootstrap.mjs apps/beta-web/server.mjs apps/beta-web/proxy.mjs \
    && chmod -R a+rX prisma
USER node
ENV NODE_ENV=production
ENTRYPOINT ["node","/app/self-host-entry.mjs"]
CMD ["api"]
