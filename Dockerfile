FROM --platform=$BUILDPLATFORM public.ecr.aws/docker/library/node:24-bookworm@sha256:19cd848a0e073d34bd8cd5545a1b6b4d28489b3e3b607366621ced442bd5f6b4 AS builder
WORKDIR /app
ENV CI=true
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack enable && corepack prepare --activate && pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.docker.json ./
COPY core ./core
COPY adapters ./adapters
COPY apps/server ./apps/server
COPY apps/web ./apps/web
RUN pnpm exec tsc -p tsconfig.docker.json && pnpm run build:web

FROM public.ecr.aws/docker/library/node:24-bookworm@sha256:19cd848a0e073d34bd8cd5545a1b6b4d28489b3e3b607366621ced442bd5f6b4 AS prod-deps
WORKDIR /app
ENV CI=true
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack enable && corepack prepare --activate && pnpm install --frozen-lockfile --prod

FROM public.ecr.aws/docker/library/node:24-bookworm-slim@sha256:235600a8101ab264e117b1768e925532262668dc9b581ef1dd7d96ced463b8e7 AS runtime
WORKDIR /app
ARG APP_COMMIT_SHA=unknown
ENV NODE_ENV=production PORT=47100 WEB_DIST_DIR=dist/web APP_COMMIT_SHA=$APP_COMMIT_SHA
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/dist/server/ ./
COPY --from=builder /app/dist/web ./dist/web
COPY drizzle ./drizzle
COPY package.json ./
COPY --chmod=755 docker-entrypoint.sh ./
USER node
EXPOSE 47100
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/api/health/live').then(r => { if (!r.ok) process.exitCode = 1; }, () => { process.exitCode = 1; })"]
ENTRYPOINT ["./docker-entrypoint.sh"]
