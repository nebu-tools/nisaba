# Nisaba Architecture

Nisaba is a self-hosted collaborative Typst editor and paper review studio shipped as a single Rust binary with an embedded web client.

## Core principles

1. **Single binary**: `nisaba` serves the embedded web client, HTTP API, WebSocket sync rooms, and PDF export workers, requiring only a data directory.
2. **One compiler**: the browser preview (`nisaba-compile-wasm`) and server PDF export (`nisaba-server`) share the same incremental Typst compiler (`nisaba-compile-core`).
3. **Durable CRDT + real files on disk**: live edits are stored durably in SQLite as Loro CRDT logs/snapshots and materialized into plain project folders on disk with explicit reconciliation.
4. **Typed API contract**: `crates/nisaba-server/src/api/` generates both `api/openapi.json` and `web/src/api/api.gen.ts`; conformance tests verify every route and limit.

## Repository layout

```text
api/
  openapi.json              generated OpenAPI spec + sync protocol metadata
crates/
  nisaba-server/            `nisaba` CLI & Axum server (auth, sync, store, disk, export, backup)
  nisaba-sync/              CRDT room state, commenter enforcement, and wire protocol
  nisaba-compile-core/      Typst 0.15.1 incremental compiler, IDE features, PDF review, reading blocks
  nisaba-compile-wasm/      wasm-bindgen (0.2.130) wrapper for browser preview
web/
  src/api/                  generated API types (api.gen.ts) and Effect HTTP client
  src/compiler/             WASM worker bridge and package/font loading
  src/editor/               CodeMirror 6 bound to Loro, Typst highlighting, intelligence, presence
  src/preview/              ReviewDesk, rendered page view, text layer, accessible Text view, PDF export
  src/sync/                 WebSocket sync client, chunked transfers, offline IndexedDB log
  src/workspace/            location routing and user preferences
  e2e/                      Playwright + @axe-core/playwright end-to-end tests
```

## Storage and hybrid disk sync

The data directory (`--data`, default `nisaba-data`) holds:

```text
DATA/
  nisaba.db                 SQLite (WAL, synchronous=FULL, foreign_keys=ON)
  secret.key                Key of the encrypted Git and share link tokens (never in a backup)
  nisaba.lock               exclusive single-process lock
  assets/<ab>/<hash>        content-addressed immutable project assets (SHA-256)
  fonts/                    administrator-installed fonts
  packages/                 cached Typst package tarballs
  projects/<id>/            default materialized project directories
  projects/.manifests/      per-project SHA-256 sync manifests
```

### SQLite + Loro CRDT

- **SQLite** stores accounts, `tower-sessions` sessions, projects, members, revocable share links, agents with their projects and the hashes of their keys, invitations, checkpoints, asset references (`project_assets`), and each project's Loro update log (`doc_updates`) plus compacted snapshots (`doc_snapshots`).
- **Durability**: writes run on a serialized write connection with `synchronous=FULL`; a sync `Ack` is sent only after the SQLite commit returns. Rooms compact into a new snapshot after 500 log entries or 8 MiB.
- **Limits**: fixed limits live in `crates/nisaba-server/src/limits.rs` (32 MiB max CRDT document + history, 32 MiB max asset upload, 64 MiB max archive import, 32 concurrent sockets per account).

### Materialized directories and reconciliation

Every project mirrors its live files (in `View::Written` plus binary assets) to disk after an idle debounce (`MATERIALIZE_DEBOUNCE`, 1.5 s):

- Default projects materialize to `DATA/projects/{project_id}/`.
- Projects linked to a host folder (`disk_path`, validated strictly inside `--projects-root` / `NISABA_PROJECTS_ROOT`, e.g., `/papers/my-paper` in Docker) materialize directly into that folder.
- Manifests in `DATA/projects/.manifests/{project_id}.json` live outside linked git repositories and record the last-materialized SHA-256 per file. Deletions in Nisaba prune only Nisaba-managed files, leaving untracked host files untouched.
- External edits on disk are detected and classified as `added_on_disk`, `modified_on_disk`, `modified_in_both`, or `deleted_on_disk`, and resolved explicitly through the reconcile API.
- GitHub sync never overwrites work silently. The first pull reports each file that differs as a conflict, except where Nisaba still holds the untouched starter. A push is refused until the newest remote commit has been merged into the project.

## Collaboration, auth, and access control

- **Sync protocol (`nisaba-sync`)**: rooms broadcast Loro 1.21 CRDT updates and ephemeral presence over WebSockets. Updates larger than 1 MiB are split into chunked transfers bounded globally by `--sync-transfer-mb` (default 256 MiB). Offline edits persist in browser IndexedDB and resync on reconnect.
- **Auth (`axum-login` + `tower-sessions`)**: email/password accounts hashed with Argon2id (bounded 4-worker pool, 16-item queue, per-email backoff). Sessions last 30 days sliding / 90 days max.
- **Roles & share links**: project members hold `owner`, `editor`, `commenter`, or `viewer` roles, with commenter restrictions enforced server-side. Owners can issue revocable share links for guest access.
- **Immediate revocation (`Grants`)**: every open WebSocket holds a grant registered under the store write lock. Sign-out, password changes, session expiry, or account deletion close sockets with `4401`; revoking a share link or removing a member closes sockets with `4004`; revoking write rights closes with `4003`.

## Agents (MCP)

People connect an agent they run themselves (Claude Code, Codex, Pi or any other MCP client) to `/mcp`. Nisaba calls no model and never sees the login or API key of a model provider: each person makes their own agent key on the account page and uses their own plan.

- **Transport**: `http/mcp.rs` serves stateless Streamable HTTP with `rmcp`. An agent key (`Authorization: Bearer nisaba_…`) is the only way in; session cookies do not work there, and agent keys do not work on `/api/`.
- **Identity**: an agent is the author `agent:<id>` of its comments and suggestions, and the members list shows it as "Claude (Ada)". Its row stays after it is revoked, so its past work keeps a name.
- **Rights**: every call computes the agent's role from its person's current role: at most commenter for `suggest`, at most editor for `full`, and only in the projects chosen for it. It has its own `Grants` entry, which ends or drops with that role.
- **Document operations** (`review.rs`): an agent quotes the text it means, which is matched with suggestions applied. Edits become the same `ins`/`del` marks the web editor writes, and pass the same commenter check in the room. A direct edit needs `full` access and an explicit `direct`.
- **Highlights**: a room keeps the last presence frame of each open editor, so `get_highlights` can tell what people have selected now. Presence is never stored.
- **`check`** compiles the project in the export child process and returns the problems by file and line, with pictures of pages on request.

### Agent panel

The panel beside the paper is a chat with the person's own Pi. Pi runs on their computer and loads one file, `web/public/nisaba-pi.js`, which this server hands out.

```text
browser ── /sync/{project}/pi (session) ──► server ◄── /mcp/pi (agent key) ── Pi ──► model provider
                                              ▲                                │
                                              └───────── /mcp (tools) ─────────┘
```

- **Relay** (`http/panel.rs`): connects the panels of one account with its one Pi; a newer Pi replaces the older one. It parses every message into its own types and keeps no conversation. Pi holds that, and sends it when a panel opens.
- **Extension**: registers the tools of `/mcp` with Pi, turns panel messages into Pi messages with the project, the open file and the selected passage, and streams the answer back. Pi connects out, so it needs no open port, and the panel works from any device of that person.
- **Panel** (`AgentPanel.ts`, `sync/pi.ts`): shows model output as plain text.
- **Why Pi and not Pi Roam**: Pi has a documented extension API. Pi Roam is a separate multi-user server in public alpha, with no documented way to embed it.

Sharing, members, project settings, Git sync and administration have no tools; people do those in the app.

## Compile pipeline and PDF export

`nisaba-compile-core` provides a shared `LiveCompiler` built on:

- **Typst 0.15.1** (`typst`, `typst-layout`, `typst-render`, `typst-pdf`) for incremental compilation, page fingerprints, raster rendering, and PDF/PDF-A-2b generation.
- **`typst-ide` 0.15.1** (`ide.rs`) for completions, hover tooltips, jump-to-preview, and click-to-source navigation.
- **`typstyle-core` 0.15.4** for Typst source formatting.
- **`lopdf` 0.48** (`pdf_review.rs`) for annotated and reviewed PDF export carrying review comments and tracked-change suggestions.
- **Accessible reading model (`reading.rs`, `text_layer.rs`)**: `reading_blocks()` extracts structured semantic reading blocks from compiled frames alongside selectable text-layer geometry.

In the browser, `nisaba-compile-wasm` runs `LiveCompiler` in a Web Worker using bundled fonts and server-cached Typst packages. On the server, PDF export spawns `nisaba __export` as a resource-limited child process (Linux `RLIMIT_AS`/`RLIMIT_CPU`/`RLIMIT_CORE`/`PR_SET_PDEATHSIG`, plus wall-clock deadline, concurrency, and queue limits).

## Web client

The frontend (`web/`) is built with **Effect 4.2** (`effect/ui/html`), **Tailwind CSS v4**, and **Vite 8**:

- **Editor (`src/editor/`)**: CodeMirror 6 bound to Loro CRDT text, Typst syntax highlighting, diagnostics, formatting, and remote cursors.
- **Preview & ReviewDesk (`src/preview/`)**: `ReviewDesk` coordinates bidirectional code↔preview navigation, tracked changes (`ins`/`del` marks with Written / Applied / Original views), anchored comment threads, and a toggleable **`Pages | Text`** view (canvas + text layer vs. semantic `reading_blocks()` output) for keyboard and screen-reader accessibility.
- **Verification**: Vitest unit tests, Oxlint, TypeScript typecheck, and Playwright E2E + `@axe-core/playwright` accessibility suites against the real server binary.

## Deployment and operations

- **Docker**: multi-stage [Dockerfile](Dockerfile) (WASM + fonts → Bun web build → Rust server binary → minimal non-root `debian:bookworm-slim` runtime) and [compose.yml](compose.yml) exposing port `8080` with `/data` and optional `/papers` volumes.
- **CLI**: `nisaba serve`, `nisaba check`, `nisaba setup`, `nisaba backup`, `nisaba restore`, `nisaba packages add`, and `nisaba api`.
- **Configuration**: every setting resolves in order: TOML (`--config` / `NISABA_CONFIG`) → environment (`NISABA_*`) → CLI flags.
- **Operations**: `GET /api/health` checks database readiness; `SIGTERM` drains active updates and closes sync sockets cleanly (`1012`).
