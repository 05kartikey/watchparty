# Build stage (monorepo: shared + server only, zero Electron download)
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/package.json
COPY packages/server/package.json ./packages/server/package.json

RUN npm ci --workspace=@watchparty/shared --workspace=@watchparty/server --include-workspace-root

COPY packages/shared ./packages/shared
COPY packages/server ./packages/server

RUN npm run build:shared && npm run build:server

# Production runtime stage
FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8787
ENV TRUST_PROXY=true

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/server/package.json ./packages/server/package.json
COPY --from=builder /app/packages/server/dist ./packages/server/dist

USER node
EXPOSE 8787
CMD ["node", "packages/server/dist/src/index.js"]
