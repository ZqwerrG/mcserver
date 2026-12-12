#!/bin/sh
set -eu
umask 077
ROOT=/opt/webmc
mkdir -p "$ROOT"
cp compose.yml compose.linux.yml webmc.slice "$ROOT/"
if [ ! -f "$ROOT/.env" ]; then
  password=$(openssl rand -hex 32)
  printf '%s\n' "POSTGRES_PASSWORD=$password" "WEBMC_IMAGE=ghcr.io/zqwerrg/mcserver:latest" "APP_BIND=127.0.0.1" "APP_PORT=18080" "ALLOWED_ORIGINS=" "TRUST_PROXY_HEADERS=false" > "$ROOT/.env"
  chmod 600 "$ROOT/.env"
fi
if ! grep -q '^POSTGRES_PASSWORD=.[^ ]' "$ROOT/.env"; then echo 'POSTGRES_PASSWORD is empty in /opt/webmc/.env' >&2; exit 1; fi
systemctl daemon-reload
systemctl start webmc.slice || true
cd "$ROOT"
docker compose --env-file .env -f compose.yml -f compose.linux.yml pull api
docker compose --env-file .env -f compose.yml -f compose.linux.yml up -d db api
docker compose --env-file .env -f compose.yml -f compose.linux.yml ps
