FROM node:24-alpine AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

FROM base AS build
WORKDIR /app
COPY . /app

RUN corepack enable
RUN apk add --no-cache python3 alpine-sdk

RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --prod --frozen-lockfile

RUN pnpm deploy --filter=@imput/cobalt-api --prod /prod/api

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
