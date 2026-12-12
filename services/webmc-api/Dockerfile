# syntax=docker/dockerfile:1
FROM rust:1-slim-bookworm AS builder
WORKDIR /app
COPY Cargo.toml ./
COPY src ./src
COPY migrations ./migrations
ENV CARGO_BUILD_JOBS=1
RUN cargo generate-lockfile && cargo build --release --locked --jobs 1

FROM debian:bookworm-slim
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=builder /app/target/release/webmc-account-service /usr/local/bin/webmc-api
USER 65532:65532
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=6s --start-period=15s --retries=3 CMD ["/usr/local/bin/webmc-api", "healthcheck"]
ENTRYPOINT ["/usr/local/bin/webmc-api"]
