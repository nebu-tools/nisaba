<img align="right" src="assets/branding/nisaba-logo.webp" alt="Nisaba logo: two mice write with quills on one long scroll under a stalk of grain" width="144" height="144">

# Nisaba

Nisaba is a self-hosted collaborative Typst editor and paper review studio. It combines real-time multi-user editing, bidirectional code↔preview reviewing with tracked changes and comments, an accessible Text view alongside rendered pages, revocable share links, disk-synced project folders, and annotated/reviewed PDF export in a single binary.

<br clear="right">

## Build and run

The fastest way to run Nisaba is with Docker Compose (see [compose.yml](compose.yml)):

```sh
docker compose up --build
```

Open `http://localhost:8080` and create the administrator account. To link projects directly to host directories, uncomment `NISABA_PROJECTS_ROOT` and the `/papers` volume in [compose.yml](compose.yml).

To build and run locally instead (requires Rust 1.94, `wasm-bindgen-cli` matching `Cargo.lock`, Bun 1.3, and Node 22+):

```sh
node scripts/build-wasm.mjs
cd web && bun install --frozen-lockfile && bun run build
cd .. && cargo run --release -p nisaba-server -- serve --data ./data --listen 127.0.0.1:8080
```

See [DESIGN.md](DESIGN.md) for the architecture, [CONTRIBUTING.md](CONTRIBUTING.md) for development checks, and [SECURITY.md](SECURITY.md) for the security model.

## License

AGPL-3.0-only. See [LICENSE](LICENSE).
