# WebMC server

Rust account service, WebRTC signaling relay and streamed WebDAV save proxy for WebMC.

The browser remains the game host. This service does not run a Minecraft world; it handles accounts, local-room signaling, and optional WebDAV save storage.

## Build

GitHub Actions runs Rust tests and publishes the multi-stage Docker image to:

`ghcr.io/zqwerrg/mcserver:latest`

The workflow uses the repository's automatic `GITHUB_TOKEN`; no personal token is stored in the repository.

## Deploy

See [`deploy/docker/README.md`](deploy/docker/README.md). The production Compose setup uses PostgreSQL with a persistent volume and applies a shared systemd slice capped at 2 CPU and 2 GiB RAM.

Do not commit `.env`, WebDAV credentials, or registry tokens.
