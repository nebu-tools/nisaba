# Contributing

Open an issue before starting a large change. [DESIGN.md](DESIGN.md) describes the architecture.

## Toolchain

- **Rust 1.94** — pinned in [rust-toolchain.toml](rust-toolchain.toml) (includes `rustfmt`, `clippy`, and the `wasm32-unknown-unknown` target).
- **`wasm-bindgen-cli`** — matching the `wasm-bindgen` version in `Cargo.lock` (`0.2.130`).
- **[Bun](https://bun.sh) 1.3** and **Node 22+** — the web client uses Effect 4.2 (`effect/ui/html`), Tailwind CSS v4, CodeMirror 6, Oxlint, Vitest, and Playwright with `@axe-core/playwright`.

## Checks

CI runs these checks. Run them before opening a pull request:

```sh
node scripts/build-wasm.mjs
cd web
bun install --frozen-lockfile
bun run typecheck
bun run lint
bun run test
bun run build
cd ..
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked -p nisaba-server --lib api::tests
cargo test --locked --workspace
```

The server embeds `web/dist-server`, so build the web client before running server tests.

### Browser E2E and accessibility tests

Playwright tests drive the real `nisaba` binary in Chromium and Firefox (including `@axe-core/playwright` accessibility checks). Each test starts an isolated server on a free port with a temporary data directory:

```sh
cargo build --release -p nisaba-server
cd web
bunx playwright install chromium firefox
bun run e2e
```

Set `NISABA_BIN` to point at a debug or custom binary. `e2e/speed.spec.ts` checks performance budgets in Chromium (`SPEED_SLACK=3` relaxes them on a busy machine), and `SHOTS=1 bun run e2e shots` writes screenshots to `/tmp/nisaba-web-shots`.

Server throughput and latency measurements are available via:

```sh
cargo test --release -p nisaba-server --test measure -- --ignored --nocapture
```

What the preview worker does after a keystroke, for a paper of 40 sections with 50 annotations:

```sh
cargo run --release -p nisaba-compile-core --example measure -- 40 50
```

## Conventions

- **API schema and generated types**: `crates/nisaba-server/src/api/` (`types.rs` and `routes.rs`) is the single source of truth for the HTTP API, WebSocket close codes, and limits. After changing any of them, regenerate and commit `api/openapi.json` and `web/src/api/api.gen.ts`:
  ```sh
  NISABA_WRITE_API=1 cargo test -p nisaba-server --lib api
  ```
  CI fails if the generated files are stale.
- **Route conformance**: every new route needs an entry in `crates/nisaba-server/src/api/routes.rs` and a handler in `crates/nisaba-server/src/http/`; `every_route_answers_as_described` verifies each route against the schema.
- **Limits**: add fixed server limits to `crates/nisaba-server/src/limits.rs` and test them at their boundaries.
- **Web API client**: call the server only through `call` in `web/src/api/client.ts` and branch on stable error `code` values rather than message text.
- **Tests and hygiene**: add tests for every behavior change. Never commit build output, `.env` files, or secrets.

## License

Nisaba is licensed under AGPL-3.0-only ([LICENSE](LICENSE)). Contributions are accepted under the same license.
