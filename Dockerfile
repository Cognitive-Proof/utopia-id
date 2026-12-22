# Utopia ID: Express (oidc-provider, the login API, DIDComm) in front of Next.js.
#
# The DIDComm kit is a sibling folder, not a published package, so it is a second build context:
#   docker build --build-context kit=../utopia-didcomm-kit -t utopia-id .
FROM node:22-bookworm-slim AS didcomm
WORKDIR /utopia-didcomm-kit
COPY --from=kit package.json package-lock.json tsconfig.json tsconfig.build.json ./
COPY --from=kit src ./src
COPY --from=kit bin ./bin
RUN npm ci

FROM node:22-bookworm-slim AS build
WORKDIR /app
# With its compiler: npm builds a linked folder again when it installs it
COPY --from=didcomm /utopia-didcomm-kit /utopia-didcomm-kit
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npx next build && npm prune --omit=dev && cd /utopia-didcomm-kit && npm prune --omit=dev --ignore-scripts

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8080 CLIENTS_FILE=config/clients.json NEXT_TELEMETRY_DISABLED=1
COPY --from=build /utopia-didcomm-kit /utopia-didcomm-kit
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/.next ./.next
COPY --from=build /app/package.json /app/next.config.ts /app/server.ts /app/tsconfig.json ./
COPY --from=build /app/lib ./lib
COPY --from=build /app/config ./config
USER node
EXPOSE 8080
CMD ["node_modules/.bin/tsx", "server.ts"]
