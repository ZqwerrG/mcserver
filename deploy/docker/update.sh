#!/bin/sh
set -eu
ROOT=/opt/webmc
cd "$ROOT"
docker compose --env-file .env -f compose.yml -f compose.linux.yml pull api
docker compose --env-file .env -f compose.yml -f compose.linux.yml up -d --no-deps api
docker compose --env-file .env -f compose.yml -f compose.linux.yml ps
curl --fail --silent --show-error http://127.0.0.1:18080/healthz
printf '\n'
