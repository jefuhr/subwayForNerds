FROM node:24.22.1-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ARG APP_BASE=/subwaysForNerds/
ENV APP_BASE=$APP_BASE
RUN npm run build && npm prune --omit=dev

FROM node:24.22.1-bookworm-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8091 APP_BASE=/subwaysForNerds/ STATE_DIR=/app/state
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/server ./server
COPY --from=build --chown=node:node /app/shared ./shared
COPY --from=build --chown=node:node /app/data ./data
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/scripts/fleet-db.mjs ./scripts/fleet-db.mjs
COPY --from=build --chown=node:node /app/scripts/fleet-db-worker.mjs ./scripts/fleet-db-worker.mjs
COPY --from=build --chown=node:node /app/scripts/fleet-backup-staging.mjs ./scripts/fleet-backup-staging.mjs
RUN mkdir /app/state && chown node:node /app/state
USER node
EXPOSE 8091
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:8091/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["npm", "start"]
