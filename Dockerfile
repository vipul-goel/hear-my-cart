# Image for a production-mode start of the server. Single stage.
FROM node:24.21.0-slim

WORKDIR /app
RUN chown node:node /app
USER node

# Manifests first, so the install layer is reused until a dependency changes.
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node apps/server/package.json apps/server/
COPY --chown=node:node apps/web/package.json apps/web/
COPY --chown=node:node packages/contracts/package.json packages/contracts/
COPY --chown=node:node packages/domain/package.json packages/domain/

# Full install, dev dependencies included. The start command needs the TypeScript loader, which is
# a dev dependency. That is why NODE_ENV is not set in this image.
RUN npm ci

COPY --chown=node:node tsconfig.base.json tsconfig.json ./
COPY --chown=node:node apps apps
COPY --chown=node:node packages packages
COPY --chown=node:node fixtures fixtures

# Builds the web page into apps/web/dist, which the server serves when it is present.
RUN npm run build

ENV APP_MODE=production
EXPOSE 3000

# The call flow and the playback tracker are left to the host, so the defaults apply unless the
# host sets them. No secret, key or port is set here either.

# This is the command of the start script, run directly so that the stop signal reaches the server.
CMD ["node", "--import", "tsx", "apps/server/src/main.ts"]
