# syntax=docker/dockerfile:1.7

# Stage 1: build the Typst preview WASM module and extract bundled fonts.
FROM rust:1.94-bookworm AS wasm-builder
WORKDIR /app
RUN rustup target add wasm32-unknown-unknown
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN WASM_BINDGEN_VER="$(awk '/name = "wasm-bindgen"/{getline; gsub(/.*= "|"/,""); print; exit}' Cargo.lock)" \
    && cargo install --locked wasm-bindgen-cli --version "${WASM_BINDGEN_VER}" \
    && cargo build --locked --release --target wasm32-unknown-unknown -p nisaba-compile-wasm \
    && mkdir -p web/src/wasm-generated web/public/fonts \
    && wasm-bindgen target/wasm32-unknown-unknown/release/nisaba_compile_wasm.wasm --target web --out-dir web/src/wasm-generated \
    && cargo run --locked --release -q -p nisaba-compile-core --example write-fonts -- web/public/fonts

# Stage 2: build the web client into web/dist-server.
FROM oven/bun:1.3 AS web-builder
WORKDIR /app/web
COPY web/package.json web/bun.lock* ./
RUN bun install --frozen-lockfile || bun install
COPY web ./
COPY --from=wasm-builder /app/web/src/wasm-generated ./src/wasm-generated
COPY --from=wasm-builder /app/web/public/fonts ./public/fonts
RUN bun run build

# Stage 3: compile nisaba-server with embedded web/dist-server.
FROM rust:1.94-bookworm AS server-builder
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY --from=web-builder /app/web/dist-server ./web/dist-server
RUN cargo build --locked --release -p nisaba-server

# Stage 4: minimal non-root runtime image.
FROM debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system nisaba \
    && useradd --system --gid nisaba --home-dir /data --create-home nisaba \
    && mkdir -p /data /papers \
    && chown -R nisaba:nisaba /data /papers

COPY --from=server-builder /app/target/release/nisaba /usr/local/bin/nisaba

USER nisaba
VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8080/api/health || exit 1

ENTRYPOINT ["nisaba", "serve", "--data", "/data", "--listen", "0.0.0.0:8080"]
