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

### Agent keys

A person can create keys for agents that they run themselves. An agent acts through `/mcp` only.

- **Storage**: a key holds 256 random bits, is shown once, and is stored as a SHA-256 hash. It is not logged.
- **Limits**: an agent never has more rights than its person has in that project at that moment, and never more than an editor. A `suggest` key is limited to comments and suggestions by the same server-side check as a human commenter. A key can be limited to chosen projects. Share-link guests cannot create keys.
- **Revocation**: revoking a key, removing the person from a project, or deleting the account ends its access at once. Changing the password or signing out everywhere does **not** revoke agent keys; revoke them on the account page.
- **Browsers**: `/mcp` ignores cookies and refuses requests whose `Origin` is another site.
- **Prompt injection**: papers and comments can hold text that tries to direct an agent. The server tells agents to treat them as material, but cannot make a model obey. Prefer `suggest` keys, limited to the projects needed, above all when others can write in the project.
- **Privacy**: what an agent reads goes to the model provider its person has chosen. The members list shows an agent once it has opened the project.

### Agent panel

The panel lets a browser session give work to a program on that person's computer, so both ends are narrow:

- **Pi has only Nisaba's tools.** The command shown starts it without its shell and file tools, other extensions, MCP servers, skills and context files, and `nisaba-pi.js` also refuses every tool that is not Nisaba's. A stolen session, or a compromised server that keeps to the relay's messages, therefore gets no shell there. The extension itself is code from this server that runs on that computer: only load it from a server you trust.
- **One account.** The relay connects a panel and a Pi of the same account only. Share-link guests have no panel.
- **Endings.** Sign-out, removal from the project and expiry close the panel; revoking the key closes Pi's connection.
- **Nothing kept.** The server neither stores nor logs what is said. It passes through the server's memory, so an administrator could read it, like the papers themselves.

### PDF export isolation

A Typst document is a program that can consume unbounded memory or CPU. Server PDF exports never compile inside the main server process: the server spawns its own binary with the hidden `__export` subcommand, sends the project snapshot over stdin, and reads the PDF from stdout.

- On Linux, the child caps address space (`RLIMIT_AS`, `--export-memory-mb`, default 1024 MiB), CPU time (`RLIMIT_CPU`), disables core dumps (`RLIMIT_CORE=0`), and sets `PR_SET_PDEATHSIG` so it exits if the parent dies.
- On all platforms, the server enforces a wall-clock deadline (`--export-seconds`, default 60 s), concurrency cap (`--export-parallel`, default 2), and queue cap (`--export-queue`, default 8).
- OS and filesystem containment is provided by the container runtime (the official Docker image runs as the unprivileged `nisaba` user with no nested Landlock/seccomp requirement).

### HTTP and browser defenses

- **Origin checks**: every non-`GET`/`HEAD` request and WebSocket upgrade must carry an `Origin` header matching the configured public URL. `/mcp` is the exception: it takes no cookies, and agents send no `Origin`.
- **Cookies**: session cookies are `HttpOnly` and `SameSite=Lax`, and add `Secure` plus the `__Host-` prefix when served over HTTPS. Non-loopback plain HTTP is refused unless `--allow-insecure-http` is explicitly set.
- **Headers**: responses include a strict Content Security Policy (`default-src 'self'`, `frame-ancestors 'none'`, `object-src 'none'`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, `Permissions-Policy`, `Cache-Control: no-store` on `/api/`, and `Strict-Transport-Security` over HTTPS.
- **Assets**: uploaded project assets are scoped to `project_assets` membership and served as `application/octet-stream` with `Content-Security-Policy: sandbox`.

### Disk-linked projects, packages, logs, and backups

- **Disk links**: linking a project to a host directory (`disk_path`) is disabled unless `--projects-root` / `NISABA_PROJECTS_ROOT` is configured, and requires a server administrator. Paths are canonicalized and validated to stay strictly inside a subdirectory of `projects_root` without `..` traversal or symlinks.
- **GitHub sync**: only a project owner can connect a repository. Git runs as a child process with the server's rights. No project file or repository file named `.git` (in any case) is ever written to disk, because git runs programs that its own configuration names. Access tokens are encrypted in the database (see **Saved tokens**); still use a fine-grained token limited to one repository. Any `https://` host is accepted, including hosts on your internal network, so limit the server's outgoing traffic if project owners are not trusted.
- **Packages**: on-demand Typst package downloads (default `https://packages.typst.org`; disable with `--no-package-downloads`) require a signed-in user (share-link guests may only read already-cached packages) and enforce archive size, unpacked size, file count, total cache size (1 GiB), and path-traversal limits.
- **Logs**: request logs record method, path (without query string), and account IDs; passwords, session tokens, email addresses, and document contents are never logged.
- **Sessions**: the database holds only a SHA-256 hash of each session ID, so a copy of it signs nobody in. The upgrade to hashed IDs ends every session once.
- **Saved tokens**: Git access tokens and share link tokens are encrypted with XChaCha20-Poly1305 in the database, each bound to its own project and repository address or its own link. The key is `DATA/secret.key`, made at the first start and readable only by the server's user, or the file named by `--secret-key-file` / `NISABA_SECRET_KEY_FILE` (64 hexadecimal digits, as `openssl rand -hex 32` prints). A named file that is missing stops the server. This protects copies of the database, not a server under someone else's control; name a key file outside the data volume to protect copies of the volume too. An upgrade encrypts the tokens already saved, but backups made before it still hold them unencrypted: replace those tokens on GitHub, revoke the share links, and make new ones.
- **Losing the key**: everything else still opens. Share links go on working but cannot be copied again, and GitHub sync asks an owner for a token.
- **Data and backups**: a single server holds an exclusive lock on `DATA/nisaba.lock`. `nisaba backup` copies the SQLite database and files while verifying asset hashes. It never copies the secret key: keep a copy of the key somewhere other than the backups, and put it back after `nisaba restore`. Treat backups with the same confidentiality as the data directory.
