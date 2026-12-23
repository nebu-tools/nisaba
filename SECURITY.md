# Security

Report vulnerabilities through GitHub's private vulnerability reporting for this repository (**Security → Advisories → Report a vulnerability**). Do not open a public issue.

Include the commit tested, impact, and steps to reproduce. Only the `main` branch receives security fixes.

## Security architecture

### Authentication and sessions

- **Sessions**: managed with `tower-sessions` and `axum-login`, persisted in SQLite. Sessions expire after 30 days of inactivity and at most 90 days after sign-in (`SESSION_TTL` / `SESSION_MAX_AGE`).
- **Passwords**: hashed with Argon2id (default 19 MiB memory, 2 iterations). Raising `passwords.memory_kib` or `passwords.iterations` transparently rehashes passwords on the next successful sign-in. Changing or resetting a password immediately invalidates every other session via SQL deletion and `axum-login`'s `session_auth_hash` check.
- **Brute-force protection**: after three failed sign-ins for an email, per-email exponential backoff starts at 1 s and doubles up to 5 minutes (tracked in memory for up to 10,000 emails). Password hashing is bounded to 4 concurrent workers and 16 queued requests; excess requests receive `503`. Put per-IP rate limiting in front of `/api/login` and `/api/setup` in your reverse proxy to mitigate distributed floods.

### Real-time access and revocable share links

Open WebSocket sync connections are tracked by `Grants` under the store write lock:

- Sign-out, sign-out everywhere, password change/reset, session expiry, or account deletion closes affected sockets immediately with close code `4401`.
- Revoking a share link closes every guest socket opened with that link immediately with close code `4004`.
- Removing a project member or deleting a project closes affected sockets with `4004`; revoking write permission closes them with `4003`.

### PDF export isolation

A Typst document is a program that can consume unbounded memory or CPU. Server PDF exports never compile inside the main server process: the server spawns its own binary with the hidden `__export` subcommand, sends the project snapshot over stdin, and reads the PDF from stdout.

- On Linux, the child caps address space (`RLIMIT_AS`, `--export-memory-mb`, default 1024 MiB), CPU time (`RLIMIT_CPU`), disables core dumps (`RLIMIT_CORE=0`), and sets `PR_SET_PDEATHSIG` so it exits if the parent dies.
- On all platforms, the server enforces a wall-clock deadline (`--export-seconds`, default 60 s), concurrency cap (`--export-parallel`, default 2), and queue cap (`--export-queue`, default 8).
- OS and filesystem containment is provided by the container runtime (the official Docker image runs as the unprivileged `nisaba` user with no nested Landlock/seccomp requirement).

### HTTP and browser defenses

- **Origin checks**: every non-`GET`/`HEAD` request and WebSocket upgrade must carry an `Origin` header matching the configured public URL.
- **Cookies**: session cookies are `HttpOnly` and `SameSite=Lax`, and add `Secure` plus the `__Host-` prefix when served over HTTPS. Non-loopback plain HTTP is refused unless `--allow-insecure-http` is explicitly set.
- **Headers**: responses include a strict Content Security Policy (`default-src 'self'`, `frame-ancestors 'none'`, `object-src 'none'`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, `Permissions-Policy`, `Cache-Control: no-store` on `/api/`, and `Strict-Transport-Security` over HTTPS.
- **Assets**: uploaded project assets are scoped to `project_assets` membership and served as `application/octet-stream` with `Content-Security-Policy: sandbox`.

### Disk-linked projects, packages, logs, and backups

- **Disk links**: linking a project to a host directory (`disk_path`) is disabled unless `--projects-root` / `NISABA_PROJECTS_ROOT` is configured, and requires a server administrator. Paths are canonicalized and validated to stay strictly inside a subdirectory of `projects_root` without `..` traversal or symlinks.
- **Packages**: on-demand Typst package downloads (default `https://packages.typst.org`; disable with `--no-package-downloads`) require a signed-in user (share-link guests may only read already-cached packages) and enforce archive size, unpacked size, file count, total cache size (1 GiB), and path-traversal limits.
- **Logs**: request logs record method, path (without query string), and account IDs; passwords, session tokens, email addresses, and document contents are never logged.
- **Data and backups**: a single server holds an exclusive lock on `DATA/nisaba.lock`. `nisaba backup` copies the SQLite database and files while verifying asset hashes; treat backups with the same confidentiality as the data directory.
