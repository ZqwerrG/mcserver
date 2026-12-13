# syntax=docker/dockerfile:1
FROM golang:1.26-bookworm AS stream
WORKDIR /app
COPY go.mod ./
COPY cmd ./cmd
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /app/bin/save-stream ./cmd/save-stream

FROM node:24-bookworm-slim AS frontend
WORKDIR /app/web
COPY web/package*.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
COPY src/*.ts ../src/
RUN npm run build

FROM node:24-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

FROM node:24-bookworm-slim
ENV NODE_ENV=production PORT=8080 DATABASE_URL=sqlite:/data/webmc.sqlite NODE_OPTIONS=--max-old-space-size=320
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY migrations ./migrations
COPY public ./public
COPY --from=frontend /app/web/dist ./web/dist
COPY --from=stream /app/bin/save-stream ./bin/save-stream
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=6s --start-period=15s --retries=3 CMD ["node", "src/healthcheck.js"]
CMD ["node", "src/main.js"]
