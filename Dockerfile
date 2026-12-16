FROM public.ecr.aws/docker/library/node:24-alpine AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

FROM base AS build
WORKDIR /app
COPY . /app

RUN corepack enable
RUN apk add --no-cache python3 alpine-sdk

# Supply-chain hardening: block all npm lifecycle scripts by default,
# then rebuild ONLY isolated-vm (the single required native C++ addon).
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --filter @imput/cobalt-api... --prod --frozen-lockfile --ignore-scripts

RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm deploy --filter=@imput/cobalt-api --prod --ignore-scripts /prod/api

RUN pnpm --dir /prod/api rebuild isolated-vm \
    && cd /prod/api \
    && node -e "import('isolated-vm').then(m => { const i = new m.default.Isolate(); i.dispose(); console.log('isolated-vm OK'); })"

FROM base AS api
WORKDIR /app

ARG COBALT_GIT_COMMIT=unknown
ARG COBALT_GIT_BRANCH=main
ARG COBALT_GIT_REMOTE=unknown

ENV NODE_ENV=production
ENV USE_SYSTEM_FFMPEG=1
ENV COBALT_GIT_COMMIT=${COBALT_GIT_COMMIT}
ENV COBALT_GIT_BRANCH=${COBALT_GIT_BRANCH}
ENV COBALT_GIT_REMOTE=${COBALT_GIT_REMOTE}

RUN apk add --no-cache ffmpeg

COPY --from=build --chown=node:node /prod/api /app

USER node

EXPOSE 9000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.API_PORT || 9000) + '/').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD [ "node", "src/cobalt" ]
