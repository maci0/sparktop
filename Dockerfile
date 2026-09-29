# syntax=docker/dockerfile:1
#
# sparktop image.
#
# Multi-arch: arm64 is the primary target because that is what a DGX Spark runs,
# but amd64 works identically since collection is agentless — the container only
# needs an SSH client path to the nodes, not to be one of them.

# ---- Stage 1: dependencies -------------------------------------------------
# One version, named once: `1.4-alpine` moves with every patch release, so two
# builds a week apart bundle different runtimes under the same tag. This is the
# floor from package.json engines and the CI matrix floor.
ARG BUN_VERSION=1.4.0
FROM oven/bun:${BUN_VERSION}-alpine AS deps
WORKDIR /app

COPY package.json bun.lock* ./
COPY packages/core/package.json packages/core/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
COPY packages/tui/package.json packages/tui/

# Full install (including dev deps) so the web bundle can be built.
RUN bun install --frozen-lockfile

# ---- Stage 2: build the web UI ---------------------------------------------
FROM deps AS build
WORKDIR /app
COPY tsconfig.json ./
COPY packages/ packages/
RUN bun run build:web

# ---- Stage 3: runtime ------------------------------------------------------
FROM oven/bun:${BUN_VERSION}-alpine AS runtime
WORKDIR /app

# openssh-client is not used for transport (ssh2 speaks the protocol directly),
# but ssh-keygen is handy for generating a key inside the container.
RUN apk add --no-cache openssh-client tini && \
    addgroup -g 10001 sparktop && \
    adduser -D -u 10001 -G sparktop sparktop

# Baked at build time so a running image can say which commit it is. `.git` is
# excluded from the build context and git is not installed, so without this the
# update check has no baseline and would report "up to date" indefinitely.
ARG SPARKTOP_COMMIT=""
ENV SPARKTOP_COMMIT=$SPARKTOP_COMMIT

ENV NODE_ENV=production \
    SPARKTOP_PORT=5757 \
    SPARKTOP_HOST=0.0.0.0 \
    SPARKTOP_CONFIG=/config/nodes.json \
    SPARKTOP_DATA=/data/sparktop.db \
    SPARKTOP_WEB_ROOT=/app/packages/web/dist

# Runtime needs only production dependencies.
#
# Every workspace member's manifest is copied, including the web package whose
# source is not shipped: bun resolves the workspace against the lockfile, and
# omitting a member makes the lockfile look stale, which --frozen-lockfile
# (correctly) refuses to work around.
COPY package.json bun.lock* ./
COPY packages/core/package.json packages/core/
COPY packages/server/package.json packages/server/
COPY packages/tui/package.json packages/tui/
COPY packages/web/package.json packages/web/
RUN bun install --frozen-lockfile --production --ignore-scripts && \
    rm -rf /root/.bun/install/cache

COPY --from=build /app/packages/core/src packages/core/src
COPY --from=build /app/packages/server/src packages/server/src
COPY --from=build /app/packages/tui/src packages/tui/src
COPY --from=build /app/packages/web/dist packages/web/dist
COPY scripts/backup.ts scripts/backup.ts
COPY tsconfig.json ./

# The history database and its backups live here. Both are declared as volumes
# in the compose file, and a fresh named volume takes the ownership of the
# directory it is mounted on, so creating them under the runtime user here is
# what makes them writable without anyone chowning a host path.
RUN mkdir -p /data /backups && chown sparktop:sparktop /data /backups

# /config holds the node registry, and the container runs read-only, so a volume
# has to be mounted there; creating it with the right owner is what lets an
# otherwise-empty named volume be writable on first use. /app is chowned
# recursively so the tree copied in above belongs to the runtime user.
RUN mkdir -p /config && chown -R sparktop:sparktop /config /app

USER sparktop
EXPOSE 5757

# Tini reaps zombies so SIGTERM shuts the collector down cleanly.
ENTRYPOINT ["/sbin/tini", "--"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:'+(process.env.SPARKTOP_PORT||5757)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["bun", "packages/server/src/index.ts"]
