# WebMC server image deployment

GitHub Actions builds the Rust service and publishes:

    ghcr.io/zqwerrg/mcserver:latest

The image contains the API, WebRTC signaling relay and streamed WebDAV save proxy. PostgreSQL runs as a separate persistent container. The game world still runs in the browser; the server does not run a Minecraft world.

## First deployment

Copy `compose.yml`, `compose.linux.yml`, `webmc.slice` and `deploy.sh` to a directory on the Debian server, then run:

    sh deploy.sh

The service binds to `127.0.0.1:18080` by default, so put it behind the existing Nginx and configure HTTPS/WebSocket forwarding. Set `ALLOWED_ORIGINS` to the exact frontend origin before using account or WebRTC APIs.

The API and PostgreSQL containers share one systemd slice with a total budget of 2 CPU and 2 GiB RAM. The individual limits are 1 CPU / 512 MiB for the API and 1 CPU / 768 MiB for PostgreSQL; the remaining slice budget is reserved for kernel/page cache and short bursts.

If GHCR is private, authenticate on the server before pulling:

    docker login ghcr.io
    docker compose --env-file /opt/webmc/.env -f /opt/webmc/compose.yml -f /opt/webmc/compose.linux.yml pull api

Do not put a GitHub token in this repository or in the `.env` file.
