# syntax=docker/dockerfile:1.7

# Stage 1: build the Typst preview WASM module and extract bundled fonts.
FROM rust:1.100-bookworm AS wasm-builder
WORKDIR /app
RUN rustup target add wasm32-unknown-unknown
COPY Cargo.toml Cargo.lock ./
COPY crates/nisaba-compile-core/Cargo.toml crates/nisaba-compile-core/Cargo.toml
COPY crates/nisaba-compile-wasm/Cargo.toml crates/nisaba-compile-wasm/Cargo.toml
COPY crates/nisaba-server/Cargo.toml crates/nisaba-server/Cargo.toml
COPY crates/nisaba-sync/Cargo.toml crates/nisaba-sync/Cargo.toml
# Install prebuilt wasm-bindgen-cli (with source fallback) and precompile all
# third-party Rust dependencies into cached Docker layers keyed on Cargo.lock.
RUN WASM_BINDGEN_VER="$(awk '/name = "wasm-bindgen"/{getline; gsub(/.*= "|"/,""); print; exit}' Cargo.lock)" \
    && ARCH="$(uname -m)" \
    && URL="https://github.com/wasm-bindgen/wasm-bindgen/releases/download/${WASM_BINDGEN_VER}/wasm-bindgen-${WASM_BINDGEN_VER}-${ARCH}-unknown-linux-musl.tar.gz" \
    && (curl -fsSL "$URL" | tar -xz --strip-components=1 -C /usr/local/bin --wildcards '*/wasm-bindgen' \
        || cargo install --locked wasm-bindgen-cli --version "${WASM_BINDGEN_VER}") \
    && mkdir -p crates/nisaba-compile-core/src crates/nisaba-compile-core/examples \
                crates/nisaba-compile-wasm/src crates/nisaba-server/src crates/nisaba-sync/src \
    && touch crates/nisaba-compile-core/src/lib.rs crates/nisaba-compile-wasm/src/lib.rs \
             crates/nisaba-server/src/lib.rs crates/nisaba-sync/src/lib.rs \
    && printf 'fn main() {}\n' | tee crates/nisaba-server/src/main.rs \
                                     crates/nisaba-compile-core/examples/write-fonts.rs \
                                     crates/nisaba-compile-core/examples/measure.rs >/dev/null \
    && cargo build --locked --release --target wasm32-unknown-unknown -p nisaba-compile-wasm \
    && cargo build --locked --release -p nisaba-compile-core --example write-fonts \
    && rm -rf crates/nisaba-*/src crates/nisaba-compile-core/examples \
              target/wasm32-unknown-unknown/release/.fingerprint/nisaba-* \
              target/wasm32-unknown-unknown/release/deps/libnisaba_* \
              target/wasm32-unknown-unknown/release/deps/nisaba_* \
              target/wasm32-unknown-unknown/release/nisaba_* \
              target/release/.fingerprint/nisaba-* \
              target/release/deps/libnisaba_* \
              target/release/examples/write-fonts*
COPY crates ./crates
RUN cargo build --locked --release --target wasm32-unknown-unknown -p nisaba-compile-wasm \
    && mkdir -p web/src/wasm-generated web/public/fonts \
    && wasm-bindgen target/wasm32-unknown-unknown/release/nisaba_compile_wasm.wasm --target web --out-dir web/src/wasm-generated \
    && cargo run --locked --release -q -p nisaba-compile-core --example write-fonts -- web/public/fonts

# Stage 2: build the web client into web/dist-server.
FROM oven/bun:1.5 AS web-builder
WORKDIR /app/web
COPY web/package.json web/bun.lock* ./
RUN bun install --frozen-lockfile
COPY web ./
COPY --from=wasm-builder /app/web/src/wasm-generated ./src/wasm-generated
COPY --from=wasm-builder /app/web/public/fonts ./public/fonts
RUN bun run build

# Stage 3: compile nisaba-server with embedded web/dist-server.
FROM rust:1.100-bookworm AS server-builder
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY crates/nisaba-compile-core/Cargo.toml crates/nisaba-compile-core/Cargo.toml
COPY crates/nisaba-compile-wasm/Cargo.toml crates/nisaba-compile-wasm/Cargo.toml
COPY crates/nisaba-server/Cargo.toml crates/nisaba-server/Cargo.toml
COPY crates/nisaba-sync/Cargo.toml crates/nisaba-sync/Cargo.toml
RUN mkdir -p crates/nisaba-compile-core/src crates/nisaba-compile-wasm/src \
             crates/nisaba-server/src crates/nisaba-sync/src \
    && touch crates/nisaba-compile-core/src/lib.rs crates/nisaba-compile-wasm/src/lib.rs \
             crates/nisaba-server/src/lib.rs crates/nisaba-sync/src/lib.rs \
    && printf 'fn main() {}\n' > crates/nisaba-server/src/main.rs \
    && cargo build --locked --release -p nisaba-server \
    && rm -rf crates/nisaba-*/src \
              target/release/.fingerprint/nisaba-* \
              target/release/deps/libnisaba_* \
              target/release/deps/nisaba_* \
              target/release/nisaba*
COPY crates ./crates
COPY --from=web-builder /app/web/dist-server ./web/dist-server
RUN cargo build --locked --release -p nisaba-server

# Stage 4: minimal non-root runtime image.
FROM debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git \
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
