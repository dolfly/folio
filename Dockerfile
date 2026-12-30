# syntax=docker/dockerfile:1

# Folio server image: the gin backend plus the built SPA, served from one
# process so a single container is the whole web deploy (DO-798). The server
# serves dist/ at "/" (SPA fallback to index.html) and /api/* from gin.

# ---- Stage 1: build the SPA -------------------------------------------------
FROM node:24-alpine AS spa
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# ---- Stage 2: build the server ----------------------------------------------
FROM golang:1.27-alpine AS server
ARG VERSION=dev
WORKDIR /src/server
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ ./
# modernc.org/sqlite is pure Go, so a static (CGO_ENABLED=0) binary is fine.
RUN CGO_ENABLED=0 go build -trimpath \
    -ldflags "-s -w -X main.version=${VERSION}" \
    -o /out/folio-server ./cmd/server

# ---- Stage 3: runtime --------------------------------------------------------
FROM alpine:3.21
RUN apk add --no-cache ca-certificates
WORKDIR /app
COPY --from=server /out/folio-server /app/folio-server
COPY --from=spa /src/dist /app/static
ENV FOLIO_STATIC_DIR=/app/static \
    FOLIO_ADDR=:8080
EXPOSE 8080
# Run as an unprivileged user. The SQLite file lives under FOLIO_DB_PATH
# (default data/folio.db); mount a writable volume at its parent directory.
USER 65534:65534
ENTRYPOINT ["/app/folio-server"]
