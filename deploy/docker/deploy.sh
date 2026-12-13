#!/bin/sh
set -eu
umask 077
ROOT=/opt/webmc
mkdir -p "$ROOT"
cp compose.yml compose.linux.yml webmc.slice "$ROOT/"
if [ ! -f "$ROOT/.env" ]; then
  printf '%s\n' "WEBMC_IMAGE=ghcr.io/zqwerrg/mcserver:latest" "APP_BIND=127.0.0.1" "APP_PORT=18080" "DATABASE_URL=sqlite:/data/webmc.sqlite" "ALLOWED_ORIGINS=" "PUBLIC_ORIGIN=" "TRUST_PROXY_HEADERS=false" "TRUSTED_PROXY_IPS=" > "$ROOT/.env"
  chmod 600 "$ROOT/.env"
fi
systemctl daemon-reload
systemctl start webmc.slice || true
cd "$ROOT"
docker compose --env-file .env -f compose.yml -f compose.linux.yml pull api
docker compose --env-file .env -f compose.yml -f compose.linux.yml up -d api
docker compose --env-file .env -f compose.yml -f compose.linux.yml ps
