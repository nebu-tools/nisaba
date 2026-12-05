# Nisaba design

Nisaba is a collaborative editor for Typst documents. Several people edit one
project at the same time, review each other's changes, discuss them in
comments, cite references, and see a live preview of the typeset pages. This
document describes how Nisaba works and why.

The design follows five rules.

1. One program. A single Rust binary serves the web client, the API and the
   sync endpoint. It needs a data directory and nothing else.
2. One source of text. The Loro document of a project is the only place where
   document text exists. Every read, every export and every history view takes
   text from it. No API writes a document body.
3. No lost acknowledgement. When the client shows "Saved", the edit is on the
   server's disk and survives `kill -9`.
4. No lost edit on the device. The client writes every change to IndexedDB as
   it happens. An edit made offline survives a reload and reaches the server
   when the connection returns.
5. One compiler. The browser preview and the server export use the same
   incremental compiler code over the same files.

## Contents

1. Repository layout
2. Data on disk
3. The project document
4. Sync protocol
5. Tracked changes, comments and history
6. Accounts and sign-in
7. References
8. Compile pipeline, fonts and packages
9. Web client
10. Export and the project archive
11. Performance targets
12. Out of scope
13. Build order
14. Running the server

## 1. Repository layout

```
api/
  openapi.json        the HTTP API and the sync protocol, generated (section 9)
crates/
  nisaba-server/      the `nisaba` binary: HTTP, accounts, sync, storage,
                      export, backup, history, archive import and export
  nisaba-sync/        rooms and the wire protocol
  nisaba-compile-core/ LiveCompiler: incremental Typst compile, page
                      fingerprints, raster and PDF output
  nisaba-compile-wasm/ wasm-bindgen wrapper of LiveCompiler for the browser
web/
  src/app/            screens, the workspace shell, commands and the API call
  src/sync/           sync client, its status, the device log in IndexedDB
                      and the project's files
  src/editor/         CodeMirror bound to Loro, Typst colours, presence
  src/preview/        preview worker and page view
  public/sw.js        the service worker that keeps the app's own files
  bench/              the test document generator and the benchmark script
  e2e/                Playwright tests against the real binary
```

The server crate is a library with a thin `main.rs`, so integration tests
start the real binary on a free port with a temporary data directory.

## 2. Data on disk

The data directory holds one SQLite database and three directories of plain
files.

```
DATA/
  nisaba.db           SQLite in WAL mode
  nisaba.db-wal
  nisaba.lock         held by the one server process that uses DATA
  assets/ab/cdef...   asset bytes, named by SHA-256
  fonts/              fonts the administrator adds
  packages/           cached Typst packages, as preview/cetz-0.3.4.tar.gz
```

One server process uses a data directory. At start it takes an exclusive
lock on `nisaba.lock` and refuses to start while another process holds it.
`nisaba setup` and `nisaba backup` work beside a running server without the
lock; `nisaba restore` writes only into an empty directory.

### Why SQLite for the update log

The log could also be one append-only file per project. I chose SQLite for
four reasons:

- Compaction must replace many log entries with one snapshot. In SQLite the
  snapshot write and the deletion of the entries it covers are one
  transaction. With files, the same step needs a write to a temporary file,
  a rename, a directory sync and a recovery rule for a crash between them.
- Accounts, sessions, memberships and checkpoints need a database in any
  case. One store gives one backup and one consistency rule.
- A file per project holds an open handle and an fsync per project. SQLite
  shares one handle and one fsync per commit across all projects.
- The database answers "what does this project hold" with a query, not with
  a directory scan.

Asset bytes stay out of the database. They are immutable and can be large,
and plain files are easy to copy, deduplicate and check.

### Tables

| Table | Holds | Since |
|---|---|---|
| `users` | id, email, display name, Argon2id password hash (nullable for OIDC-only users), `is_admin`, created time | N2 |
| `identities` | OIDC issuer and subject linked to a user | N8 |
| `sessions` | SHA-256 of the session token, user, sign-in time, expiry | N2 |
| `invitations` | SHA-256 of the invitation token, project, role, creator, expiry, used time | N8 |
| `projects` | id, name, created time, time of the last change | N2 |
| `members` | project, user, role (`owner`, `editor`, `commenter`, `viewer`) | N2 |
| `doc_updates` | project, sequence number, Loro update bytes | N2 |
| `doc_snapshots` | project, Loro snapshot bytes | N2 |
| `checkpoints` | project, id, name, Loro frontiers, author, time, kind (`manual`, `auto`, `restore`, `import`) | N7 |
| `assets` | asset hash, size | N2 |
| `project_assets` | project, asset hash: the assets uploaded to or imported into that project | N2 |
| `settings` | key and value; holds the SHA-256 of the first-run setup code while one is open | N2 |

The project's epoch comes with the archive import (N9), and its entrypoint
with the choice of entry file; until then the entry file is `main.typ`.
Every table that names a project deletes its rows with the project (`ON
DELETE CASCADE`).

The connection uses `journal_mode=WAL`, `synchronous=FULL`,
`foreign_keys=ON` and `auto_vacuum=INCREMENTAL`. `synchronous=FULL` makes
each commit durable before SQLite returns. The server acknowledges an update
only after that return. Every write goes through one connection, under one
lock; reads that may run beside a write (a room that opens, a list, a
session) use a second, read-only connection.

### Writes

An update from a client goes through the project's room:

1. The room checks that the bytes decode as a Loro update and that the
   sender's role allows the change.
2. The room skips the update when the server already holds all of it.
3. The room inserts the bytes into `doc_updates` and commits. In the same
   step, under the write lock, it asks the sender's grant again (section
   4) and checks that the project still exists.
4. The room imports the update into its in-memory document.
5. The room sends the update to the other clients in the project.
6. The room sends the sender an `Ack` with its version vector.

A new project is one transaction: the project row, its owner, its asset
rows and the first entry of its log, which holds its first files. The asset
files are written and synced before it. A crash leaves the whole project or
none of it.

The server can be stopped at any point of a write. The test
`a_crash_at_any_point_of_a_write_loses_nothing_acknowledged` kills it at
each point (`crates/nisaba-server/src/crash.rs` lists them) and checks after
a restart that every acknowledged update is there, that the update on its
way is there once or not at all, and that the client's resend makes the
server equal to the client. The test `a_torn_log_is_never_read_as_an_update`
cuts the write-ahead log at every length inside its last transaction; each
cut database opens and holds that transaction whole or not at all.

When the disk is full, or a file size limit is reached, the write fails and
nothing of it is kept. The room closes the socket with 4500 and sends no
Ack; an upload or a new project gets HTTP 507. The server stays up and keeps
serving what it has. The server handles `SIGXFSZ`, so a file size limit
fails the write instead of ending the process.

An asset upload writes the bytes to a temporary file, syncs it, renames it to
its hash and syncs the directory. Then, in one transaction, it records the
asset and a `project_assets` row for the project it was uploaded to. Only then
does the server add the file entry to the Loro document. A crash can leave an
unreferenced asset file, never a reference to a missing file.

At start, before it takes requests, the server deletes asset files that no
row refers to, and temporary files a crash left.

An asset belongs to the projects that hold a `project_assets` row for it.
Bytes are reachable only through such a project, by a member of it:
`GET /api/projects/{id}/assets/{hash}` answers 404 unless the caller is a
member and the project holds the asset, and the export resolves only assets
the project holds. A hash in a document grants nothing. Someone who learns the
hash of another project's image and writes it into their own document gets a
compile error that the file is missing, not the bytes. Uploading the same
bytes to another project adds a row for that project; the file on disk is
shared.

A project's stored document, its snapshot plus its log, may grow to 32 MiB.
The limit covers the text and its history. Asset files do not count toward
it, and asset storage has no limit yet. An update past the limit is refused
with close code 4130. When the update comes in parts (section 4), the server
refuses it at its declared length, before any part arrives. An update that
would fit, but for the space an unfinished update in parts holds, is closed
with 1013 and sent again. An upload or
import whose file entries would pass the limit gets HTTP 413. The limit holds
after a restart, because the room counts what the store holds.

### Compaction

The room counts log entries and bytes since the last snapshot. After 500
entries or 8 MiB, it exports a full snapshot. It does this after it has
queued the Ack of the update that made the compaction due, in a task of its
own, and without the write lock, so no client waits for it and updates go
on. Then, under the write lock, in one transaction the store writes the
snapshot and deletes every log entry whose end version is inside the
snapshot's version vector. An entry that arrived while the snapshot was
being made stays in the log. Opening a room imports the snapshot and then
the remaining log entries in one read transaction. A stored entry that does
not import means the database was changed by hand or damaged; the room then
refuses to open, rather than show a document without it.

The snapshot keeps the full edit history. History is how checkpoints, version
views and restores work, so the design never trims it. A busy project grows by
about the size of its typed text times a small factor. The project archive
(section 10) can export a project without history if a project grows too
large.

An asset file is deleted when no `project_assets` row refers to it. Rows go
away only when a project is deleted. An asset that a file stopped using stays,
because history can still show that file.

### Deleting a project

Only an owner deletes a project. In one transaction the store deletes the
project row, which deletes its members, log, snapshot and asset rows with
it, and the `assets` rows no other project holds. In the same step, under the
write lock, it ends every sync grant of the project, so its sockets close
with 4004 ("this project was deleted"). Then the server closes the room and
forgets it, deletes the asset files no other project holds, and gives the
freed database pages back to the file system (`PRAGMA incremental_vacuum`).
A crash after the commit leaves files no row refers to; the next start
deletes them.

### Backup and restore

`nisaba backup DEST` writes a consistent copy while the server runs. It
copies the database with SQLite's online backup API in one step, which is
one read transaction and so one moment of the database, while the server
goes on writing. Then it copies the asset, font and package files that are
not already in `DEST`. The database copy comes first. Every asset the copied
database refers to was on disk before the database row that refers to it,
so the copy is complete. A second run copies only new files. Each file is
written under a temporary name, synced and renamed, and each asset is checked
against its hash, so a damaged asset stops the backup instead of being
copied. A backup is itself a data directory.

`nisaba restore BACKUP` copies a backup into the data directory, which must
not exist or be empty; it never writes over data. It checks the database
with `PRAGMA integrity_check`, every asset against its hash, and that every
project's document loads, in a directory beside the target, and moves that
directory into place only when every check passed. Stop the server first.
The test `a_backup_under_writes_restores_every_project` backs up while four
clients write, restores into an empty directory, and compares every project.

Clients that hold edits made after the backup still have
them in IndexedDB. When they reconnect, the server's version vector shows that
it lacks those edits, and the clients send them again. A restore from backup
therefore loses only edits that no open client still holds.

## 3. The project document

Each project is one Loro document. One document per project, rather than one
per file, gives four things: a checkpoint is one version of the whole
project; a restore is one update; renaming or moving a file is a map change,
not a copy between documents; and a client needs one socket per project.

The document has these root containers:

| Container | Type | Content |
|---|---|---|
| `files` | map | file id to a map with `path` and either `text` (a Loro text) or `hash` (an asset's SHA-256) |
| `threads` | map | thread id to a comment thread (section 5) |
| `references` | map | reference id to one CSL-JSON item as a JSON string (section 7) |
| `settings` | map | entrypoint path and other project settings |

File ids are random. Two people who create `notes.typ` at the same moment get
two entries, and the file list shows both. One entry never silently replaces
the other's text. The client shows a conflict marker and the users rename one
of the files.

The server changes the document in only one way. It builds a Loro update with
its own peer id and passes the update through the room, as a browser would.
Seeding a new project, adding an uploaded asset, importing an archive and
restoring a checkpoint all work this way. No server code writes text into the
in-memory document directly.

## 4. Sync protocol

Nisaba speaks its own protocol, version 2. Each WebSocket binary message is
one frame: a `u8` type followed by its fields. A blob is a big-endian `u32`
length followed by that many bytes.

| Type | Frame | Direction | Fields |
|---|---|---|---|
| 1 | Hello | client to server | protocol version (`u8`), client version vector (blob) |
| 2 | Welcome | server to client | catch-up (blob), server version vector (blob) |
| 3 | Update | both | Loro update (blob) |
| 4 | Ack | server to client | server version vector (blob) |
| 5 | Presence | both | Loro ephemeral-store bytes (blob) |
| 6 | Heartbeat | both | none |
| 7 | Begin | both | total length of the frame that follows in parts (`u32`) |
| 8 | Part | both | part number from 0 (`u32`), bytes (blob) |

A WebSocket message is at most 1 MiB plus a small header. A frame longer than
1 MiB, such as the update with a large offline backlog or the snapshot for a
client that joins, goes as a Begin and then parts of 1 MiB, the last one
shorter. The receiver joins the parts and reads the result as one frame. Both
directions use the same code (`split` and `Assembler` in `nisaba-sync`, and
`frames.ts` in the client), and the server uses it for Welcome too. The rules:

- The receiver keeps at most the declared total. When the Begin arrives,
  the server reserves the declared total against what the project has left
  under its 32 MiB limit, and closes before it keeps a single part if it
  does not fit. The reservation counts as stored until the update is
  written or the transfer ends, so two clients cannot each start a transfer
  that fits only alone. The close code is 4130 when the update is too large
  for what the project stores, and 1013 when only another reservation is in
  the way, because that one ends.
- All transfers on the server together hold at most `--sync-transfer-mb`
  MiB (default 256, at least 32). A Begin beyond that is closed with 1013,
  and the client sends again after its backoff.
- Each transfer has a deadline from its Begin: 30 s plus 8 s for each
  started MiB of the declared total, so 38 s for 1 MiB and 4 min 46 s for
  32 MiB, about 115 KiB/s. When it passes, the server drops the parts, gives
  back the reservation and the budget, and closes with 4008. The client
  reconnects and sends the difference again.
- Parts come in order, each exactly once. A missing, repeated or
  out-of-order part, more bytes than declared, another frame between the
  parts, or a part without a Begin closes the socket with 4000.
- Nothing is applied until the last part arrives, and the joined update is
  applied in one transaction. A socket that drops in the middle leaves
  nothing behind; the next connection sends the whole difference again.

The socket URL `/sync/{project}` names the project, so Hello carries no
project id. The WebSocket close frame carries every error as a code and a
reason (below), so there is no error frame and no goodbye frame. A frame with
an unknown type, a short frame or bytes after the end of a frame closes the
socket with 4000.

A socket belongs to the session that opened it, and holds a grant that
carries the user's role in the project. The store changes or ends the grant
in the same step, under the same write lock, that changes the access:

| Change | Effect on the socket |
|---|---|
| Sign-out, sign-out everywhere, a password change in another session, the account deleted | closed with 4401 |
| The session expires | closed with 4401, within a minute |
| The user is removed from the project, or the project is deleted | closed with 4004 |
| The role changes so that the user may no longer write | closed with 4003 |
| The role changes otherwise, as from viewer to editor | stays open; the next update follows the new role |
| The session is renewed | stays open until the new end |

The close frame's reason says which change it was, such as "your session
expired" or "you are no longer a member of this project". The room asks the
grant again when it writes an update, inside the store's lock under which
access changes, so an update that waited for the lock while access ended or
the role dropped is not written, not sent on and not acknowledged. The
socket loop also checks the grant before each frame and while it waits to
send one. Expiry is checked during the socket's life, at least once a minute.

When the server stops, each socket closes with 1012 between two frames, so
an update the server has received is written and acknowledged first.

The session cookie authenticates the socket. The server refuses the upgrade
with HTTP 403 unless the `Origin` header equals the public address (section
6), so a hostile page cannot open a socket with the user's cookie. A handshake
without an `Origin` header is refused too. A socket without a valid session
is accepted and closed at once with 4401; a socket for a project that does
not exist, or of which the user is not a member, is closed with 4004. The two
cases look the same, so a socket does not reveal which project ids exist.

### The connection

1. The client opens the socket and sends Hello with the version vector of its
   local document, or an empty blob when it holds nothing.
2. The server sends Welcome. The catch-up holds every operation the client
   lacks, as Loro update or snapshot bytes; the client imports either kind
   the same way. It is empty when the client lacks nothing. The version
   vector is what the server holds.
3. The client exports every change the server's version vector does not
   include and sends it as one Update.
4. From then on, the client sends each local change as an Update when the
   change happens. It does not wait for the previous Ack.
5. The server sends an Ack after each update it has committed. An update the
   server already holds gets an Ack without a second write.

The client does not keep a queue of unsent updates. It computes what to send
from the last version vector it received in a Welcome or an Ack. A lost frame,
a dropped socket or a server restart therefore needs no special case: the next
connection sends the difference again, and Loro ignores operations it already
holds.

### The no-lost-ack rule

The server sends an Ack only after the update is committed to SQLite with
`synchronous=FULL`. The Ack carries a version vector, not a sequence number.
The room writes an update to the log before it imports it, so its document
never holds an operation that is not durable, and every version vector in a
Welcome or an Ack is safe to count as saved.
The client says "Saved" only when the acknowledged version vector includes
the version vector of its local document. These two rules mean that "Saved"
is never shown for an edit that a crash can remove. The integration test
`an_acknowledged_edit_survives_kill_9` sends 50 edits, waits for the Ack that
covers them, sends `SIGKILL` to the server at once, restarts it on the same
data directory, and checks the text through the HTTP read and through a new
sync client.

### The device log

The client stores every update it makes or receives in an IndexedDB object
store, in the order it saw them. When a project opens, the client imports
these entries before it connects, so the editor shows the last state the
device knew, also offline. When there are more than 50 entries at start, and
after every 50 appends while the project is open, the client replaces the
entries with one snapshot in one IndexedDB transaction. It does this when
the main thread is idle.

A log belongs to one account and one project: its entries carry the key
`{user id}/{project id}`. Two people who use one browser never see each
other's unsent text, and a person who signs in again finds theirs. Signing
out does not delete it.

Two tabs of one person write to the same log. Every entry carries a random
mark of the tab that wrote it, and a tab remembers the keys of the entries
it read at start. Before it compacts, it imports every entry that has
another tab's mark and that it did not read, so the snapshot holds what the
other tab wrote, and a snapshot never replaces an edit it lacks.

The database also holds, per account, the projects opened on this device
with their name and the person's role. The project list shows them when the
server cannot be reached.

### What the client says about the connection and the changes

The sync client reports one status with two independent parts, and
`web/src/sync/status.ts` turns it into words. The top bar always answers
"have my changes reached the server?". A banner under it appears only when
the person should know more or can do something.

The connection (`link`):

| Link | When |
|---|---|
| connecting | The first connection of this visit has no Welcome yet. |
| live | Welcome arrived. |
| reconnecting | The connection ended and the client tries again after its backoff. The cause is `network` (1000, 1006, 4000 and a connection that was silent for 45 s), `restarting` (1012) or `busy` (1013, 4002, 4008, 4029, 4500). |
| ended | The client stopped: `signed-out` (4401), `removed` (4004), `full` (4130), `updated` (4400) or `failed` (three malformed frames in a row). |

The changes (`changes`):

| Changes | Meaning |
|---|---|
| saved | The newest version vector the server sent includes every local change. This stays true while disconnected, until the person edits. |
| saving | Live, and some changes are not acknowledged yet. |
| kept | Some changes are not on the server; every one is in IndexedDB. |
| unsafe | IndexedDB failed or is unavailable, and some changes exist only in memory. |
| unknown | Before the first Welcome of a visit, with no edit made in it. |

The client also holds `access`, `write` or `read`. A viewer and a commenter
read: the client sends no update and the editor is read-only. After 4003
the client sets `read` itself, reconnects and reads on. Until the workspace
knows the person's role, from the server or from this device, the client
reads and sends nothing, and the top bar says what the connection does, not
"Read-only".

What the top bar says:

| State | Text |
|---|---|
| Live, saved | Saved |
| Live, saving | Saving… |
| Live, saving for 10 s without an Ack | Saving… the server has not confirmed yet |
| Connecting | Connecting… and, after an edit, "Changes are kept on this device." |
| Reconnecting, network | Offline. Everything is saved. / Offline. Changes are kept on this device. |
| Reconnecting, 1012 | The server is restarting. (and the same second sentence) |
| Reconnecting, busy | The server is busy. (and the same second sentence) |
| Read access | Read-only |
| Ended, 4401 | Signed out |
| Ended, 4004 | No access |
| Ended, 4130 | Not saved: the project is full |
| Ended, 4400 | Reload needed |
| Ended, malformed frames | Sync failed |
| Unsafe, in any link | Not saved on this device |

The banner says, in whole sentences: for a viewer, that the role does not
allow editing; after 4003, that the role changed, that earlier changes are
kept on this device and were not sent, and it offers the open file's text
as a download; while reconnecting, what happened and when the next try is,
with "Try now" (for a lost network only after 10 s); after 4401 and 4004,
the server's reason from the close frame and the way on ("Sign in", "Back
to projects"); for a full project, that the edits are kept on this device
and that copying the text into a new project lets the person go on.

In the unsafe state the page asks for confirmation before it closes.

The workspace asks the server for the person's role when it opens, when the
server closes with 4003, when the tab becomes visible, and once a minute.
A role that allows writing again sets `access` back to `write`, and the
client sends what the server lacks, including changes kept from before.

### Close codes and failure handling

| Code | Meaning | Client action |
|---|---|---|
| 1000 | Normal close | Reconnect when the page needs the project again. |
| 1006 | Connection lost | Reconnect with backoff. |
| 1012 | The server is stopping; it finished every update it had received | Reconnect with backoff. |
| 4000 | Malformed frame, or parts out of order, or a Presence frame over 64 KiB | Reconnect with backoff. After three in a row with no Ack between them, stop and show "Sync failed" with a Reload button. |
| 4004 | Unknown project, or the user is not a member, was removed, or the project was deleted | Stop; the top bar says "No access" and the banner gives the reason. The editor is read-only. |
| 1013 | Try again later: the server holds too many large updates in parts at once, or an unfinished one holds the space this update needs in its project | Reconnect with backoff and send again. |
| 4002 | Too slow | The client did not read its frames: its queue on the server filled, or one frame waited 30 s to be sent. Reconnect with backoff. |
| 4008 | An update in parts did not finish before its deadline | Reconnect with backoff and send again. |
| 4003 | Not allowed: the role does not allow the update, or changed so that the user may no longer write | Reconnect and continue read-only; ask the server for the role. Local changes stay in IndexedDB and go out if the role returns. |
| 4029 | Too many connections: the project has too many sockets, or the account has 32 open | Reconnect with backoff. |
| 4130 | The update, or its declared length, does not fit beside what the project stores, under its 32 MiB | Stop; do not retry. The save state says "Not saved: the project is full", and a note says that the edits are kept on this device and that copying the text into a new project lets the user go on. |
| 4400 | Protocol version mismatch | Show "Nisaba was updated. Reload to continue." Local changes stay in IndexedDB and go out after the reload. |
| 4401 | No valid session: never had one, signed out, signed out everywhere, expired, ended by a password change in another session, or the account was deleted | Stop; the top bar says "Signed out" and the banner gives the reason and a "Sign in" button. Local changes stay in IndexedDB and go out after the sign-in. |
| 4409 | Project replaced | Planned with the archive (section 10): offer the unsent changes as a download, then clear the device log and reload. |
| 4500 | Server error, such as a full disk; nothing of the update was kept | Reconnect with backoff. |

`nisaba_sync::close::ALL` holds this table; the API description and the
client's `Close` constant are made from it. No other code is sent; the
close code 4091 of the old server does not exist.

Backoff starts at 0.5 s, doubles to 30 s and has random jitter. It goes back
to 0.5 s only on an Ack, or on a Welcome when the client has nothing to send,
so a client whose update keeps failing waits longer each time. The server
closes with a 2 s limit on the close frame: it sends the frame and reads,
discarding, until the client answers it, so frames the client sent are not
left unread, which would end the connection with a TCP reset that can hide
the close code. A client that reads nothing cannot hold its socket open. The client
sends a Heartbeat every 20 s and the server answers with one. The server
closes a socket that sends nothing for 60 s.

The epoch is a random value per project. It changes only when an archive
import replaces the project's document. A restore from backup does not change
it, because there the clients' extra edits are wanted.

### Presence

Cursors and selections travel as Loro ephemeral-store bytes in Presence
frames. The server sends each one to the other clients in the project. It
does not store them and keeps no list of who is present; each client builds
that list from the frames it receives.

## 5. Tracked changes, comments and history

### Tracked changes

Tracked changes are Loro rich-text marks on the file's text. Marks belong to
the characters they cover, so they move correctly when other people edit
around them at the same time.

There are two mark keys:

- `ins` covers text that someone proposes to add. Its value is
  `{id, author, time}`. It expands at its end, so typing at the end of a
  suggestion extends it.
- `del` covers text that someone proposes to remove. Its value is the same
  shape. It never expands. The text stays in the document until someone
  accepts the deletion.

In suggesting mode, the editor turns each edit into marks. Typed text gets an
`ins` mark. Deleting text that is not one's own suggestion puts a `del` mark
on it instead of removing it. Deleting text inside one's own `ins` mark
removes it.

Accepting an insertion removes its mark. Accepting a deletion removes the
text. Rejecting does the reverse. Each action is one ordinary Loro change, so
undo, history and sync need nothing extra.

Commenters may only suggest. The room checks each update from a commenter:
the update may add text only inside a new `ins` mark by that commenter, and
may remove text only inside that commenter's own `ins` marks. It may add `del`
marks and change thread containers. The room refuses any other update with
close code 4003. Until this check exists (build step N4), the room refuses
every update from a commenter.

The export reads marks too. "As written" leaves the text as it is, with
suggested insertions and suggested deletions both present. "With suggestions
applied" removes `del` text and keeps `ins` text. "Original" removes `ins`
text and keeps `del` text. Each view is a short function over the text and its
marks. The server and the client each have one copy of it, and a shared test
fixture keeps the two copies equal. The server's copy is
`project::text_in_view`, which the export's `view` parameter uses, and the
fixture is `crates/nisaba-server/tests/fixtures/views.json`; the client's
copy comes with N4.

### Comments

A thread is a map in `threads`:

```
{ file: file id,
  start: Loro cursor (encoded), end: Loro cursor (encoded),
  quote: the text the thread was opened on,
  resolved: bool,
  messages: list of { id, author, time, body, edited } }
```

Loro cursors stay attached to characters through concurrent edits. When the
anchored text is deleted, both cursors fall on the same position. The panel
then shows the thread under "Text removed" with its stored quote. Comment
bodies are plain text with line breaks. Each message is a separate list item,
so two replies at once never overwrite each other.

### History and checkpoints

Loro keeps every operation, so any past version can be rebuilt from its
frontiers. A checkpoint is a row with a name and the frontiers of the
document at that moment.

- The server makes an automatic checkpoint for a project after 30 minutes of
  editing activity, and when the last client leaves after a session of
  editing.
- A user with the editor or owner role can make a named checkpoint.
- The server makes a checkpoint before every restore and every archive
  import into an existing project.

The history panel lists checkpoints. Selecting one shows the project's files
at that version, and a diff of each changed file against the current text.
The server builds a version view by forking the document at the frontiers.

A restore never rewinds the document. The server computes, for each file,
the change from the current text to the checkpoint's text, using Loro's text
diff. It applies the changes as one update through the room. Clients see a
normal edit, which they can undo, and nobody's later work is lost in history.

## 6. Accounts and sign-in

### The public address

`--public-url` names the address people type into the browser, such as
`https://nisaba.example.org`: a scheme, a host and an optional port, nothing
else. Without it, a server that listens on a loopback address uses
`http://` and that address, and a server that listens on any other address
refuses to start. A plain `http://` public address is accepted only when its
host is loopback (`localhost`, a name under `.localhost`, `127.0.0.0/8` or
`::1`). `--allow-insecure-http` accepts a plain-http address on the network
anyway; passwords and session cookies then cross it unencrypted. TLS is left
to a reverse proxy in front of the server.

Three things follow from the public address: the session cookie (below), the
origin check on every request that changes state, and the origin check on
the sync socket. Both origin checks compare the `Origin` header with the
public address, ignoring ASCII case.

### First run

When the database has no users and the server can be reached from other
machines, the server makes a setup code at start: 128 random bits written as
eight groups of four hex digits. It prints the code once on standard output
and stores only its SHA-256 in `settings`. Each start replaces the code. The
server counts as reachable from other machines unless both the listen
address and the public address are loopback; then it makes no code.

The setup page asks for the code when one is open, and for a name, an email
address and a password of at least 8 characters. The server compares the
SHA-256 of the code, with everything but hex digits dropped and in lower
case, against the stored hash in constant time. Checking that no user exists,
checking the code, inserting the account and deleting the code are one
`BEGIN IMMEDIATE` transaction, so two setups at once make exactly one owner;
the other gets 409. A wrong code gets 403. Before it hashes the password, the
server makes the same two checks outside the transaction. So once an owner
exists, setup answers 409 without any password work, and a wrong code costs
no hash either. Setup has no rate limit: a limit would let anyone lock the
owner out, and 128 bits cannot be guessed.

The first account is the server administrator. Without the code, a stranger
on the same network could take the server before its owner does.

`nisaba setup --email E` makes the first account from the terminal of the
server's machine. It reads the password from standard input, needs no setup
code, works beside a running server, and refuses when an account exists.

### Local accounts

Passwords use Argon2id with the `argon2` crate's default parameters: 19 MiB
of memory, 2 passes, 1 lane. The settings `passwords.memory_kib` and
`passwords.iterations` raise them, never below the defaults. A hash stores
the parameters it was made with, so a hash made before a raise still
verifies; when it does, the sign-in stores a new hash of the same password
with the current parameters. The test
`a_hash_from_today_is_rehashed_when_the_parameters_rise` checks both. A
password has 8 to 1024 bytes and at least 8 characters. At most
four hashes run at once, on blocking threads, and at most 16 more requests
wait for one. A request beyond that gets 503 with `Retry-After: 1` at once.
A sign-in for an unknown email checks the password against a fixed hash made
with the same parameters, so both cases take the same time.

The server stores a session as the SHA-256 of a random 32-byte token. Behind
an https public address the browser holds the token in a cookie named
`__Host-nisaba_session` with `Secure`, `HttpOnly`, `SameSite=Lax` and
`Path=/`; the `__Host-` prefix makes the browser refuse it unless it is
secure, has that path and names no domain. Behind plain http the cookie is
`nisaba_session` with the same attributes except `Secure`. The cookie's
`Max-Age` is the time left until the session ends.

A session ends 30 days after its last renewal and never later than 90 days
after sign-in. `GET /api/session` renews it, at most once a day: it moves
the end to 30 days from now, or to the 90-day mark if that comes first, and
sends the cookie again. The client calls that route when it starts and at
least once a day while it stays open, so a person who uses Nisaba signs in
again once in 90 days, and a session nobody uses ends after 30. Renewal
moves the end of the session's open sync sockets too. No other route renews
a session.

Signing out deletes the session row and closes the session's sync sockets
(section 4). Signing out everywhere (`POST /api/logout-everywhere`) does that
for every session of the account. A password change needs the current
password, counts a wrong one as a failed sign-in of the account's email
(below), and ends every other session of the account; the session that made
the change stays. Making a session deletes the expired ones.

Every request other than `GET` and `HEAD` must carry an `Origin` header equal
to the public address, or the server answers 403. Browsers send `Origin` on
every such request, so a page of another site cannot make one with the
user's cookie, and `SameSite=Lax` keeps the cookie off cross-site
subrequests. There are no separate CSRF tokens. `GET` routes change nothing a
page of another site could want: the only writes a `GET` makes are the
renewal of the caller's own session and a package added to the cache.

Failed sign-ins slow down the email they were for. The first three cost
nothing. After that the next attempt must wait 1 s, then 2 s, 4 s and so on
up to 5 minutes; earlier attempts get 429 with `Retry-After` and no password
work. A sign-in that works clears the count, and an email with no failure
for an hour starts over. Unknown emails count the same way, so the answer
does not show which emails have accounts. The server keeps counts for at
most 10,000 emails and drops the oldest beyond that. This slows guessing one
password. It does not stop a flood of sign-ins spread over many emails;
SECURITY.md says to put a rate limit in the reverse proxy for that.

Other limits: a request body may be 64 KiB, an asset upload 32 MiB and a
project import 64 MiB (413 beyond). An account may hold 32 sync sockets at
once; the next one is closed with 4029. A project may have 64 sockets open
at once; the next one is closed with 4029. A display name has 1 to 100
characters, a project name 1 to 200, an email at most 254 bytes, and a file
path in a project at most 512 bytes, relative, with no empty part, no `.`
and no `..`. `crates/nisaba-server/src/limits.rs` holds every fixed limit,
and the API description lists them under `x-nisaba-limits`.

### Accounts

Until invitations exist (N8), the administrator makes accounts:
`POST /api/admin/users` with an email, a name and a first password, which
the person changes after signing in. The administrator lists accounts and
deletes one. Deleting an account deletes its sessions and memberships and
closes its sync sockets with 4401. The server refuses to delete the last
administrator, and an account that is the only owner of a project, until
its projects are deleted or have another owner.

### Roles

| Action | owner | editor | commenter | viewer |
|---|---|---|---|---|
| Read files, preview, export | yes | yes | yes | yes |
| Edit text, upload files, manage references | yes | yes | no | no |
| Suggest changes, comment | yes | yes | yes | no |
| Accept or reject suggestions | yes | yes | no | no |
| Make and restore checkpoints | yes | yes | no | no |
| Invite and change members | yes | no | no | no |
| Rename, archive or delete the project | yes | no | no | no |

The server administrator manages accounts and server settings. Being an
administrator gives no access to projects.

All four roles exist from N2. Until build step N4 adds the check of
suggestions, the room refuses every update from a commenter, so a commenter
reads like a viewer. An owner adds a member by the email of an existing
account, with a role, changes a member's role, and removes a member; any
member may remove themself. A project always keeps an owner: the server
refuses to remove or demote the last one (409). An owner may make another
member an owner. Section 4 says what each change does to an open socket:
it takes effect at once. Adding by email tells an owner whether an account
has that email; SECURITY.md says so.

### Invitations

An owner makes an invitation for a role. The server returns a link with a
random token and stores only its hash. The link works once and expires after
seven days. Following it, a new person makes an account (or signs in with
OIDC), and an existing user signs in. Nisaba does not send email; the owner
sends the link. The administrator can make a password-reset link for any
account in the same way.

### OIDC

OIDC is optional. The administrator sets an issuer URL, a client id and a
client secret in the server settings. Sign-in uses the authorization-code
flow with PKCE. The server links an identity to a user by issuer and subject.
An unknown identity can sign in only through an invitation, unless the
administrator turns on open sign-up for that issuer. Nisaba reads no roles
or groups from the identity provider. Project roles live only in `members`.

## 7. References

Nisaba uses [pinakes](https://github.com/nebu-tools/pinakes), a separate Rust
library, for reference import, citation keys, duplicate detection and
Hayagriva output. pinakes works on CSL-JSON items, the same form the project
document stores, so Nisaba keeps no reference model of its own.

### In Nisaba

A project's references live in the `references` map of its document, one
CSL-JSON item per entry, keyed by a random id. A change replaces the whole
item. References therefore sync, appear in history and go into the archive
like everything else.

There is one citation system: Typst's own. Authors cite with `@key` and print
the list with `#bibliography`. The compiler sees the project's library as a
generated file `references.yml` in Hayagriva format, built by pinakes.
Authors write `#bibliography("references.yml")`. A
project can also carry its own `.bib` file; Typst reads it directly. Nisaba
adds no citation syntax and no numbering step of its own.

The references panel imports a file or pasted text in any format pinakes
reads, shows duplicates before it adds anything, and lets the user edit an entry.
The editor completes `@` with keys from the library and from `.bib` files in
the project.

## 8. Compile pipeline, fonts and packages

### LiveCompiler

`nisaba-compile-core` has one public compiler type, `LiveCompiler`. A host
creates it for an entrypoint, writes each file once, and then writes only the
files that change. The compiler holds its Typst world for its lifetime, so
Typst's memoized results survive between compiles and a small edit
recompiles only what it affects.

```rust
impl LiveCompiler {
    pub fn new(entry: &str, fonts: &[FontEntry]) -> Result<Self, String>; // catalogue only, no font data
    pub fn add_font(&mut self, index: usize, data: Vec<u8>) -> Result<(), String>;
    pub fn add_font_file(&mut self, data: Vec<u8>) -> usize; // a font outside the catalogue
    pub fn add_package(&mut self, spec: &str, files: Vec<(String, Vec<u8>)>) -> Result<(), String>;
    pub fn set_today(&mut self, year: i32, month: u8, day: u8);
    pub fn write(&mut self, path: &str, contents: FileContents); // Text or Bytes
    pub fn remove(&mut self, path: &str);
    pub fn compile(&mut self) -> Compiled; // page hashes, sizes, problems, missing fonts and packages
    pub fn page_rgba(&self, index: usize, pixel_per_pt: f32) -> Option<(u32, u32, Vec<u8>)>;
    pub fn pdf(&self, kind: PdfKind) -> Result<Vec<u8>, String>; // Plain or A2b
}
```

Build step N10 adds three methods for the text layer and the jumps between
source and preview:

```rust
    pub fn page_text(&self, index: usize) -> Vec<TextRun>;  // text, position, size
    pub fn source_at(&self, index: usize, x: f32, y: f32) -> Option<(String, usize)>;
    pub fn preview_at(&self, path: &str, offset: usize) -> Vec<(usize, f32, f32)>;
```

`compile` returns a 128-bit hash for each page. Equal hashes mean equal pages.
When a compile fails, the compiler keeps the last good layout, and `compile`
reports the problems together with the old pages. Each problem has a path and
a UTF-16 range, which is what the editor uses.

### The preview

The browser runs `LiveCompiler` in a dedicated worker.

1. The page sends the worker each file once, then only files whose text or
   hash changed, and a removal for each path that left the document, so a
   renamed or deleted file is gone from the preview as it is from the export.
   Asset bytes come from `/api/projects/{id}/assets/{hash}` and are cached by
   hash. A response other than 200 is a failure (below).
2. While a compile runs, or assets load, the page collects further changes.
   When the step ends, it sends one new compile request. At most one compile
   is in flight.
3. The worker compiles, compares page hashes with the previous compile, and
   reports the new page sizes and the list of changed pages.
4. The worker rasterizes the changed pages that are on screen, at the pane's
   width times the device pixel ratio. It sends each page as an `ImageBitmap`,
   which the page draws into a canvas without copying.
5. Changed pages that are off screen are marked stale. The page asks for them
   when they scroll into view. When the pane changes its width, the visible
   pages are drawn again at the new width.

The page learns which files changed from the file index (section 9), which
follows the document's events. A key press reads the text of the one file it
changed and sends that file; the other files are neither read nor compared.
The compiler replaces a file's text by its common start and end with the
old text, so Typst parses again only around the edit, and its memoized
results keep every part of the layout the edit did not touch.

The worker also answers a request for the PDF of the last layout that
compiled. The workspace uses it when the server does not hold every change
this device holds (section 9).

Rasterizing in the worker matters. An SVG page of the test document is about
400 KB of markup. Inserting one into the page cost the main thread about
210 ms, and keystroke-to-page latency was 640 ms. With bitmaps the main thread
spends under 1 ms per page, and the median latency is 82 to 88 ms (section 11).

### The text layer

Each page comes with a text layer: the page's text runs, built from the page
frame, laid out as transparent text over the bitmap at the same positions. A
user can select and copy text in the preview. A click in the preview opens
the source file at the clicked text, which Typst finds from the span of that
text. A command in the editor and the palette jumps from the cursor to the
matching place in the preview and scrolls it into view. The worker sends the
text layer with the bitmap of the same page, so the two never disagree.

### When the preview fails

`Feed` (web/src/preview/feed.ts) decides what the page sends and when; its
states are idle, fetching assets, compiling and failed, and its unit tests
drive each path. Every path out of fetching and compiling clears the gate:

- The worker answers `done` for the current compile: idle, and compile again
  if anything changed meanwhile.
- The worker says `failed` (the compiler or its fonts could not load, a font
  file did not answer 200, or the compiler threw), the worker raises an
  error, or a message cannot be read: failed.
- A compile runs longer than 30 s: failed. The worker is busy and cannot be
  asked to stop, so it is terminated.
- An asset does not answer 200, or does not arrive within 15 s: the fetch is
  aborted, and the feed fails. The next compile runs without that asset, so
  Typst names the missing file, and the asset is fetched again beside it.
  When it arrives the preview compiles again.

Every wait has a deadline and can be aborted. So an edit or a Retry in any
state but idle leads to a compile of the newest text within a bounded time.
The table of states and events is at the top of `feed.ts`, and a test covers
each cell. The feed keeps what the worker holds as a tagged value, text or
asset, so a text that looks like an asset hash is never taken for one.

Each layout and page message carries the id of its compile. The page drops a
message from an older compile, such as a late page from a compile the
watchdog gave up on, and a message from a worker that was replaced.

When the newest compile has errors, or the preview failed, the last good
pages stay on screen, dimmed, under the label "Showing the last version that
compiled.".

On failure the page terminates the worker, starts a new one, forgets what it
sent, and shows the message with "Retry now". It retries by itself after 1,
2, 5, 10 and then every 20 s, at once on the next edit, and when the browser
comes back online. A retry sends every file again. A compile that works
resets the delays. The preview never switches to a server compile.

### The date

`datetime.today()` is the caller's local calendar date. The worker sets the
date from the browser's clock before every compile, and the page compiles
again one second after local midnight, so a preview left open past midnight
shows the new day. The export link carries the local date as
`?today=YYYY-MM-DD`. The server uses it when it lies within one day of the
server's UTC date, which covers every time zone, and otherwise uses the UTC
date. A request without the parameter, or with a malformed one, gets the UTC
date. Two exports of the same files on the same local day are therefore
equal byte for byte.

### Rules for the preview

- The preview path has no PDF. The worker draws pages from the compiled
  layout; only export makes a PDF.
- At most one compile is in flight.
- The preview never falls back to a server compile. A failed or slow compile
  shows a message and a retry button and stays in the browser.
- The preview holds exactly the document's files. The test
  `agreement.test.ts` renames and deletes files and checks that the preview's
  compiler gives the same result as a fresh compile of every file, which is
  what the export does; the server test `export_follows_a_rename_and_a_delete`
  checks the export side with the same document.

### Export

`GET /api/projects/{id}/export.pdf?today=YYYY-MM-DD&view=written&standard=pdf`
reads the files from the project's room in the asked view (section 5),
resolves the assets the project holds and the packages its files import,
and compiles them in a child process with every font the server holds.
`standard=pdf-a-2b` asks for PDF/A-2b, dated by the `today` the export uses. The server keeps no compilers between exports. Typst's PDF
output depends only on its input, so the export equals, byte for byte, a
compile of the same files anywhere else. The test
`export_reads_the_same_state_as_sync` checks this: it edits through sync,
exports through HTTP, compiles the client's copy of the text locally and
compares the bytes. The same property lets an offline client make the PDF
itself.

A document is a program, and `#("x" * 1000000000000)` or a loop that never
ends is a valid one. The export therefore runs in a child: the server starts
its own binary with the hidden subcommand `__export`, an empty environment
and the temporary directory as working directory, writes the files to its
standard input and reads the PDF from its standard output. Before it starts
the child, the server marks every descriptor it holds beyond 0, 1 and 2
close-on-exec, also those it was started with, so the child inherits none.
The child:

1. asks the kernel to kill it when the server ends (`PR_SET_PDEATHSIG`);
2. sets `RLIMIT_AS` to the memory limit, `RLIMIT_CPU` to the time limit plus
   one second, and `RLIMIT_CORE` to 0;
3. reads the request and loads the embedded fonts;
4. checks that it holds no file descriptor but 0, 1 and 2 and runs no
   thread but its own, and exits otherwise;
5. confines itself (below);
6. compiles and writes the PDF, or writes the problems and exits with 2.

The sandbox makes four promises about a confined child:

- Files: it reads only what the server wrote to its standard input and
  writes only to its standard output. It can open, create, truncate, rename
  or delete no file, and change no file's mode, owner, times or extended
  attributes.
- Sockets: it can create no socket of any family, TCP, UDP and Unix alike,
  and no socket pair, and it holds no descriptor that is one.
- Processes: it cannot signal, trace or read the memory of another process,
  or change another process's limits or scheduling.
- Privileges: it runs with `no_new_privs`, so nothing it runs gains rights.

Landlock keeps the file promise. It needs ABI 3 (Linux 6.2), the first that
can refuse truncation; the child handles every file right of ABI 3 and
grants none. A seccomp filter keeps the other promises: `socket`,
`socketpair`, `io_uring`, `ptrace`, `process_vm_readv`, the pidfd calls and
signals to any process but the child's own fail with `EPERM`, and so do the
path-based mode, owner, time and attribute calls Landlock does not cover. On
`x86_64` the x32 calls fail too. Landlock does not take away network access
here; seccomp does, by refusing the socket itself.

The sandbox fails closed. At start the server checks, on a thread of its
own, whether the kernel has Landlock ABI 3 and can install the seccomp
filter, and prints one line that says whether exports are sandboxed. There
is no middle state: if either is missing, every export is refused with 503
and a message that says why, unless the server was started with
`--allow-unsandboxed-export`. The child is told whether the sandbox is
required, and when it is, it exits rather than compile if any step above
fails. An export without the sandbox keeps the rest: the compiler sees only
the project's own files, which the server writes to the child's standard
input, and the memory, CPU and time limits, the kill when the server ends,
the parallel cap and the queue still apply. It loses the four promises: a
bug in the compiler could then read or change any file the server's user
can, open network connections, or signal the server.

The test `tests/sandbox.rs` runs on the kernel it finds. It fails, and does
not skip, when that kernel cannot sandbox exports. For each promise it
starts a child that confines itself the way an export does and tries the
forbidden thing: UDP, TCP and Unix sockets, a socket pair, reading, creating
and truncating a file, and signalling the parent. Each try must fail
confined and succeed unconfined. It also starts a real export child with a
leaked descriptor, which must refuse to run. CI runs it as a step of its
own on Ubuntu 24.04, so a runner whose kernel cannot sandbox fails the build.

A child never outlives its request. The server kills it and waits for it
when the deadline passes, when the request is dropped because the client
went away, and when the server stops on SIGTERM or Ctrl-C. A stopping server
waits at most 5 s for open requests and sockets. If the server is killed
outright, the kernel kills the child. Tests check each case through `/proc`:
no export child is left, and none is a zombie.

The server answers:

| Outcome | Status | Message |
|---|---|---|
| PDF | 200 | |
| Compile problems | 422 | `compile_failed`, with the problems as `problems`, each with its file and range |
| Allocation failed or `SIGKILL`/`SIGABRT` | 422 | "the export ran out of memory: …" with the limit |
| Deadline passed or `SIGXCPU` | 422 | "the export ran out of time: …" with the limit |
| All slots and the queue full | 503 with `Retry-After: 30` | "the server is busy with other exports; try again in a minute" |
| No sandbox and no `--allow-unsandboxed-export` | 503 | "exports are turned off on this server: it cannot sandbox them …" |
| The server is stopping | 503 | "the server is stopping; try again in a minute" |
| Anything else | 500 | what the child wrote |

The limits are settings:

| Flag | Default | Meaning |
|---|---|---|
| `--export-memory-mb` | 1024 | address space of one export child, at least 64 |
| `--export-seconds` | 60 | wall-clock deadline, at least 1 |
| `--export-parallel` | 2 | exports that run at once |
| `--export-queue` | 8 | exports that wait for a slot; beyond this, 503 |
| `--allow-unsandboxed-export` | off | run exports even when the system cannot sandbox them |

The server tests run exports with small limits: a terabyte string under
512 MiB answers "out of memory", a nested loop under 5 s answers "out of
time" while a second export with no queue answers 503, and a normal export
works after each.

Linux is the target. Other systems have neither Landlock nor seccomp, so
they refuse exports unless the server is started with
`--allow-unsandboxed-export`. Then the child runs as a separate process with
the deadline, the kill, the parallel cap and the queue, so the server
survives any document, but none of the four promises holds and there is no
memory limit: a document that allocates without end can exhaust the
machine's memory before the deadline.

An export may ask for PDF/A-2b (`standard=pdf-a-2b`). The file is dated
with the export's date at midnight UTC, so it too is the same byte for byte
for the same files on the same day.

### Fonts

Typst needs fonts. The WebAssembly module holds none. The WASM build writes
each font as its own file named by its hash, plus `fonts.json`, the catalogue
of every font with its family, style and weight. The server embeds them with
the web client and serves the font files with a one-year immutable cache
lifetime; `fonts.json` is revalidated on each visit. The compiler starts with
the catalogue only. When a compile needs a face whose data it lacks, it
reports the face in `missing_fonts`. The worker fetches those files, adds
them and compiles again, so a document downloads only the faces it uses. The
server export adds every font from its embedded copy before it compiles.
The fonts are the Typst defaults: Libertinus Serif, New Computer Modern and DejaVu Sans
Mono. The administrator can add fonts to `DATA/fonts`. At start the server
reads every `.ttf`, `.otf`, `.ttc` and `.otc` file there, names it by a hash
of its bytes, and adds its faces to the catalogue it serves as
`/fonts/fonts.json`, revalidated by its `ETag`; a file Typst cannot read is
left out with a warning in the log, and a font added later counts from the
next start. The export sends the child every added font with its request. A
project can carry its own font files, and the export adds any `.ttf`,
`.otf`, `.ttc` or `.otc` file in the project; Typst reads no WOFF or WOFF2.

### Packages

A document can import packages from the Typst package registry, such as
`@preview/cetz:0.3.4`. The server answers `GET /packages/{namespace}/{name}/{version}.tar.gz`,
to a signed-in person, from `DATA/packages`. On a cache miss, and if the
administrator allows network access (`packages.download`, on unless the
server is started with `--no-package-downloads`), it downloads the package
from the registry (`packages.registry`, `https://packages.typst.org`) within
30 s, checks that the archive has at most 16 MiB and unpacks to at most
64 MiB and 4096 files with no path that leaves the package and a
`typst.toml`, and stores it under a temporary name, synced and renamed. Two
requests for one missing package share one download. A package the registry
lacks is 404; a registry that cannot be reached is 502. The browser worker asks the server for a package the first
time a compile reports it missing, unpacks it into the compiler, and keeps
the archive in IndexedDB. The server export uses the same cache.

Offline, a client can use every package it has cached, and the server can use
every package in `DATA/packages`. `nisaba packages add @preview/cetz:0.3.4`
fills the cache ahead of time for servers without network access. A package
that is not available gives a compile problem that names the package and says
that it is not available.

The export finds the packages a project needs by reading every
`@namespace/name:version` in its `.typ` files, and then in the `.typ` files
of those packages, at most 64 in all. A name in a comment counts too;
loading one package more than needed costs nothing but the download. The
compiler gets each package's files with `LiveCompiler::add_package`.

## 9. Web client

### Solid for the interface

Screens, panels, dialogs, lists and the command palette use Solid
(`solid-js`). The client has seven screens, seven panels and many lists that
change while the user looks at them: files, people present, suggestions,
threads, references, problems and checkpoints. Solid's fine-grained signals
update the DOM nodes that read a value and nothing else. There is no
virtual-DOM pass, so there is no render cycle between an event and the
screen.

CodeMirror, the preview canvases, the two workers and the sync client stay
imperative modules. A Solid component creates each one in its element when
it mounts and destroys it on cleanup. Sync and compile events become signals:
the sync client sets the save state, the people present and the file list,
the preview worker sets the pages and the problems, and components read those
signals.

The client has one module per screen and per panel. It has no `effect`
library and no schema library.

The code of the workspace (the editor, Loro, the sync client) is a separate
chunk. The sign-in screen and the project list do not load it; the project
list fetches it in the background, so a project opens at once.

### The editor binding

`web/src/editor/binding.ts` binds one CodeMirror view to one Loro text. An
edit in the editor is written to the Loro text in the same step and
committed under the binding's own origin; nothing waits for the network or
the compiler. Every other change to that text reaches the editor as the
deltas Loro reports: an import from the server, an undo, a replace across
the project. Loro's JavaScript positions and CodeMirror's are both UTF-16
offsets. The binding is Nisaba's own and replaces the patched
`loro-codemirror` package.

Undo is Loro's `UndoManager`, so it takes back this person's changes and
leaves other people's text alone. One manager lives as long as a file is
open in the editor; opening another file starts a new undo history. File
tree changes are committed under the origin `tree`, which undo skips, so
Ctrl+Z in the text never renames a file. A replace across the project is
one commit, and one undo takes it back in every file.

### Files

`web/src/sync/files.ts` holds every change the file tree makes: a new text
file, a rename or move (one change of `path`), a folder move (the `path` of
each file in it, in one commit) and a delete. They are changes to the
project document and sync like text. The client checks a path with the
server's rules before it writes it. An uploaded file whose name ends like a
text file and whose bytes are UTF-8 becomes text in the document; the same
path again replaces the text. Any other upload goes to
`POST /api/projects/{id}/assets`, and the client then removes older entries
with that path.

`FileIndex` reads the document once and then follows its events. It tells
its listeners which texts changed, and turns a text into a string again
only after it changed. The preview, the search and the outline read through
it, so a key press costs one read of the file it changed and nothing for
the others.

### Presence

Each client keeps one entry in a Loro ephemeral store under its peer id:
the person's name, the file they are in and their selection as Loro
cursors. The entries travel in Presence frames (section 4). The top bar
shows the other clients as initials; choosing one opens their file. The
editor draws the cursors and selections of clients that are in the same
file, with the person's name. An entry that is not refreshed for 30 s is
dropped; a client refreshes its own every 10 s.

### The app's own files, offline

A service worker (`web/public/sw.js`) keeps the app's own files, so the
page loads while the server cannot be reached. Files under `/assets/` and
the font files are answered from its cache first; the page and every other
file from the network first, with the last good answer as the fallback. It
keeps no answer of the API, no project file and nothing of the sync socket.
`shell.json`, written by the build, lists the hashed files of the current
build; files of older builds are dropped from the cache.

The app remembers who was signed in. When `GET /api/session` fails for
lack of an answer and a person is remembered, the app starts for that
person from what IndexedDB holds for their account: the project list names
the projects on this device, and such a project opens, edits and typesets
from the device log. The app asks the server again every 5 s. With nobody
remembered, it shows the error and a retry button.

### HTTP API types

The HTTP API and the sync protocol have one description, `api/openapi.json`,
an OpenAPI 3.1 document. The server makes it from its own code: the JSON
bodies are Rust types in `crates/nisaba-server/src/api/types.rs`, whose JSON
Schemas `schemars` writes; every route is an entry of the table in
`api/routes.rs` with its method, path, who may call it, its body and its
limit, its answers and its error codes; and the frames, the close codes
(section 4) and the fixed limits come from `nisaba-sync` and `limits.rs`
under the keys `x-nisaba-sync` and `x-nisaba-limits`. The router registers
its handlers by the entries of that table, so a route cannot exist without
being described. The TypeScript in `web/src/app/api.gen.ts` is made from the
description alone: a type for each schema, `ERROR_STATUS`, `Close`,
`FrameType`, `PROTOCOL`, `PART`, `LIMITS`, and `Routes` and `ROUTES`, which
give each route's method, path, query, body, answers and error codes. Both
files are committed, and CI fails when either differs from what the server
code makes. `nisaba api` prints the description.

Every error is one JSON shape, `ApiError`: a stable `code` the client may
branch on, a `message` a person can read, and, when they apply, the request
`field` it is about, `retry_after` in seconds (also sent as `Retry-After`),
and the `problems` of a failed export. The description lists each code with
its HTTP status and meaning, and each route with the codes it may send. This
holds also when axum refuses a body, a query, a path or a method, and when a
handler panics. The test `every_route_answers_as_described` walks the
description and calls every route on the real binary with valid input and
with each kind of invalid input the description implies, and checks every
answer against the schemas.

In the client, `call(route, { params, query, body })` in
`web/src/app/api.ts` is the only way to the API. It takes a route's name
from `Routes`, so the path parameters, the query, the body and the answer
are typed by the description. A refusal is an `ApiFailure` with the
server's `code`, `message`, `field`, `retry_after` and `problems`. When no
answer in the error shape comes, as with a lost connection or an error page
of a proxy, the code is `unreachable`, the one code the client makes
itself. Any route that answers `not_signed_in` makes the app ask for the
session again, which shows the sign-in screen.

Every form shows the server's `message` next to the `field` the error
names, and puts the cursor there. For the codes that name no field
(`wrong_credentials`, `wrong_setup_code`, `email_taken`, `already_member`)
the form says which field the message belongs to. No screen compares the
text of a message. `too_many_attempts` and `busy` carry `retry_after`; the
form counts the seconds down and holds its button until they have passed.

### Serving the client

The server embeds the built client and serves it. Files under `/assets/` and
`/fonts/` carry a content hash in their name and are kept for a year
(`immutable`); every other file, `index.html` and `fonts.json` among them, is
revalidated by an `ETag` made from its SHA-256, and a matching
`If-None-Match` gets 304. A path that names no file gets `index.html`, so
the client can route it, except under `/api/`, `/sync/`, `/packages/`,
`/fonts/` and `/assets/`, where it is a 404 in the error shape. The build
writes a Brotli and a gzip copy beside each large file, and the server sends
the one the request takes; JSON and text answers of the API are compressed
on the fly the same way. An asset of a project and a font file take one
byte range (`Range: bytes=a-b`), answered with 206, or 416 when it lies past
the end. A server built without the client answers its pages with 503
`web_client_missing` and a sentence that says how to build it; the API works
without it.

Every answer, an error too, carries these headers:

| Header | Value |
|---|---|
| `Content-Security-Policy` | `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`; an asset gets `sandbox` instead |
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `no-referrer` |
| `X-Frame-Options` | `DENY` |
| `Cross-Origin-Opener-Policy` | `same-origin` |
| `Cross-Origin-Resource-Policy` | `same-origin` |
| `Permissions-Policy` | camera, microphone, geolocation, payment and USB off |
| `Strict-Transport-Security` | `max-age=31536000`, behind an https public address only |

API answers carry `Cache-Control: no-store` unless they set their own.

### Screens

Each screen has an address, and the server answers every such address with
the client, so a reload stays on the screen.

| Screen | Address | Content | Since |
|---|---|---|---|
| Setup | any, while no account exists | First-run form: setup code when the server needs one, name, email, password. | N3 |
| Sign in | any, while nobody is signed in | Email and password. "Sign in with …" when OIDC is set (N8). | N3 |
| Projects | `/` | Projects you are a member of, most recent first; a filter by name; "New project"; per project: rename and delete for an owner, members, leave. A mark on projects this device holds. "Import archive" comes with N9. | N3 |
| Workspace | `/p/{project}`, `?file=` names the open file | The editor for one project (below). | N3 |
| Account | `/account` | Name, password, theme, sign out, sign out on every device. Editor preferences come later. | N3 |
| Accounts | `/admin` | Administrators only: every account, a form that makes one with a first password, delete. Password-reset links and OIDC settings come with N8, the package cache with N6. | N3 |
| Invitation | | Make an account or sign in, then join the project. | N8 |

Members and roles are a dialog, opened from the project list and from the
workspace: the list, and for an owner a form to add a member by email, a
role choice per member and a remove button. Anyone may leave. The server's
refusal to drop the last owner is shown at the member it was about.

### The workspace

```
┌──────────────────────────────────────────────────────────────────────┐
│ ‹ Projects  Rock pools ▾ │ chapters/ch02.typ      ● Saved  BE  Share  PDF  ⌘ │
├──┬───────────┬─────────────────────────────┬─────────────────────────┤
│F │ file tree │                             │                         │
│O │ or outline│          editor             │        preview          │
│S │ or search │                             │                         │
│  │           │                             ├─────────────────────────┤
│  │           │                             │ problems                │
├──┴───────────┴─────────────────────────────┴─────────────────────────┤
│ 1 error, 0 warnings                      Editor  28 pages  Line 4, column 9 │
└──────────────────────────────────────────────────────────────────────┘
```

The top bar holds the way back to projects; the project name, which opens
a menu with Members and roles, Rename, Leave and Delete; the open file's
path; the save state; the people present; Share, which opens the members;
PDF; and the command palette. Project settings and the archive download
join the menu with their build steps.

The left rail switches the left panel between Files, Outline and Search;
References and History join it with N5 and N7. The right side is the
preview, with the list of problems under it; the review list joins it with
N4. A status line at the bottom shows the problem count, short messages,
the person's role, the page count and the cursor position.

A problem names its file and line. Choosing one opens that file and
selects the range. The editor underlines the problems of the open file
only: a problem in an included file marks nothing in the file that includes
it. Compiler ranges are UTF-16 offsets into the file the compiler names,
which are editor positions as they are. F8 and Shift+F8 walk the problems.

Every action is a command (`web/src/app/commands.ts`). The command palette
(Ctrl+K or Cmd+K) lists every command, file and heading, so no feature
depends on finding its button. F1 opens a sheet of every key. The keys:

| Key | Does |
|---|---|
| Mod+K | Command palette |
| Mod+P | Go to a file |
| Mod+Shift+E, Mod+Shift+O, Mod+Shift+F | Files, outline, search in the project |
| Mod+B, Alt+Shift+P | Show or hide the side panel, the preview |
| Alt+Shift+E, or Escape outside the editor | Go to the editor |
| F8, Shift+F8 | Next, previous problem |
| Alt+N | New file |
| Mod+Shift+D | Download the PDF |
| Mod+S | Says that Nisaba saves by itself, and the save state |
| F1 | Keyboard shortcuts |
| Mod+F, Mod+G, Mod+D, Mod+Shift+L, Alt+G | In the editor: find and replace, find next, add the next occurrence, select every occurrence, go to a line |

Mod is Cmd on a Mac and Ctrl elsewhere. Tab indents in the editor; Escape
and then Tab leaves it. In the file tree the arrow keys move, Enter opens,
F2 renames or moves, and Delete deletes.

Project search runs in the client. The client holds every text file of the
project, so it searches them directly and shows matches by file with their
lines; it can match case, whole words and regular expressions, and lists at
most 2000 matches. Replace-all is one Loro change.

PDF downloads the server's export when the server holds everything this
device holds: the connection is live and the changes are saved. Otherwise
the compiler in the browser makes the PDF from the text on this device, so
the file never lacks a change the person can see, and it works offline. A
document with errors gives no PDF and a message that says so.

The interface has a light and a dark theme. It follows the system until
the person picks one; the choice is kept on the device. Colours are
variables of the style sheet, and the editor and its syntax colours use the
same variables. The display face is Libertinus Serif, the face Typst sets
documents in by default; the page takes it from the font files the server
already holds for the typesetter.

The layout holds from 900 px wide. Below 720 px the workspace shows one
pane at a time, picked in a bar at the bottom: the pages first, then the
source, the files and the search. The project list and the other screens
reflow to one column.

### Loading, empty, offline and error states

Loading:

- Opening a project shows the file tree and the editor from the device log
  as soon as IndexedDB answers, before the socket connects.
- The first time, the preview loads the compiler. The preview pane says
  "Loading the typesetter…" with the megabytes received, and "Preparing the
  preview…" before and after that. After the first time the browser cache
  and the service worker serve it. Naming a step that takes longer than 3 s
  ("Waiting for the server", "Typesetting 28 pages") comes later.

Empty:

- No projects: one sentence that says what a project is, and "Start a
  project". "Import an archive" comes with N9.
- An empty file: a hint line in the editor that disappears on typing.
- A file without headings: the outline says what a heading is.

Offline:

- The top bar says "Offline. Changes are kept on this device." After 10 s a
  quiet banner says that editing and the preview continue and that the
  changes go to the server on reconnection, with the time of the next try
  and "Try now".
- PDF uses the browser compiler. Members, rename, leave, delete and upload,
  which need the server, are disabled.
- A project never opened on this device cannot open offline, and the
  workspace says so. The Projects screen marks the projects the device
  holds, and lists only those while the server cannot be reached.

Errors:

- A compile error keeps the last good pages, dims them, and labels them
  "Showing the last version that compiled". A list under the preview shows
  the problems. Selecting a problem opens its file at its range. The editor
  underlines the ranges that lie in the open file.
- Losing write access (4003) turns the editor read-only with a banner. Local
  changes stay on the device and the banner offers the open file's text as
  a download.
- An ended session (4401) stops sync and says so in the top bar and a
  banner with "Sign in". Unsent changes stay in IndexedDB.
- When the session request fails, the app shows the error and a retry
  button, and retries by itself every 5 s.
- When IndexedDB is unavailable, as in some private windows, the top bar
  says "Not saved on this device" while changes are unacknowledged, and the
  page asks for confirmation before it closes.

## 10. Export and the project archive

The Export button offers PDF (as written, with suggestions applied, or
original; normal or PDF/A-2b) and the project archive.

The project archive is a zip file:

```
rock-pools.zip
  nisaba.json         format version, project name, entrypoint, export time
  files/...           every project file at its path, text and assets
  references.json     the library as a CSL-JSON array
  comments.json       threads: file path, quoted text, line and column, messages
  history.loro        optional: the Loro document with full history
```

`files/` is a complete Typst project. `typst compile files/main.typ` works on
it without Nisaba, provided the library is written out as
`files/references.yml`, which the export does. `history.loro` is included
unless the user turns it off.

Importing an archive creates a new project. When `history.loro` is present
and valid, the server imports it, so history, suggestions and comment anchors
come back exactly. Otherwise it builds a new document from `files/`,
`references.json` and `comments.json`. An owner can also import an archive
into an existing project, which replaces its document. The server first makes
a checkpoint, then changes the project's epoch, so open clients get close code
4409 and do not mix their caches with the new document.

Import limits: at most 500 MB uncompressed, 10,000 entries, and a compression
ratio of at most 100 to 1 per entry. Paths are normalized. An entry with an
absolute path, a `..` component or a duplicate path stops the import.

## 11. Performance targets

| Measure | Target | Measured |
|---|---|---|
| Binary start to listening, empty data directory | < 200 ms | 50–54 ms |
| Empty data directory to a usable editor (setup, new project, editor open) | < 2 s | 0.58–0.62 s |
| Empty data directory to the first preview page | < 3 s | 0.82–0.88 s |
| First preview of a 28-page project with figures and 60 references, fresh browser context | < 2 s | 1.39–1.46 s |
| Keystroke to painted page, median, 28 pages, pixel ratio 1 | < 100 ms | 82–88 ms |
| Keystroke to painted page, 95th percentile, pixel ratio 1 | < 200 ms | 101–148 ms |
| Keystroke to painted page, median / 95th percentile, pixel ratio 2 | < 120 / 200 ms | 82 / 107 ms |
| Incremental compile of one changed chapter | < 80 ms | 61–66 ms (median) |
| Raster of one A4 page in the worker, pixel ratio 1 / 2 | < 30 ms | 9 / 25 ms |
| Server PDF export of the 28-page project | < 1 s | 0.29–0.41 s |
| Update to Ack on a local network, 95th percentile | < 50 ms | 5.0–5.9 ms over loopback (see below) |
| Room open, snapshot plus 500 log entries | < 100 ms | 8.1–8.7 ms for a snapshot of 1 MiB of text and 499 entries (see below) |
| First visit, compiler download on a 50 Mbit/s link | < 3 s | 7.8 MB module (brotli) plus the faces the document uses; about 1.3 s by size, not measured on a link |
| Key press to its character on screen, median / 95th percentile, 28 pages | < 33 / 50 ms | 12.6 / 19.8 ms |
| Key press to its character on screen, median, project with 1 MiB of text | < 33 ms | 19.5 ms |
| Project with 1 MiB of text to the open file in the editor, from the server / from the device log | < 1.5 / 1 s | 0.39 / 0.30 s |
| Main-thread tasks of 50 ms or more while typing, 28 pages and 1 MiB | none | none |
| Longest main-thread task while the 1 MiB project opens from the device log | < 100 ms | 55 ms |
| After 12,000 key presses (an hour of typing): growth of the page's heap / of its process | < 60 / 500 MB | 2.1 / 115 MB |
| After 12,000 key presses: entries in the device log | at most 110 | 25 |
| Concurrent editors in one project | 20 | not measured |
| Open projects on one server, 2 GB RAM | 200 | not measured |

Each measured range covers three runs on a 12-core x86-64 workstation with headless
Chromium, a release build, the server on a loopback address, and a fresh
browser profile and data directory for each run. The two server rows were
measured in build step N2 by `crates/nisaba-server/tests/measure.rs` on a
release build, in two runs on a shared 24-thread machine whose load average
was 14 to 31 at the time, so they are indications only. The test document is
generated by `web/bench/fixture.mjs`: a field guide to rock pools in ten
chapter files, with five SVG figures, five PNG figures, an outline and 60
BibTeX entries cited throughout.

The seven client rows from "Key press to its character" on are measured by
`web/e2e/speed.spec.ts` in headless Chromium, which fails beyond a target.
It runs by hand and not in CI, because it needs a quiet machine;
`SPEED_SLACK` multiplies the targets on a busy one. The numbers are from
one run in build step N3 on the same workstation while its load average was
6 to 12, with no slack. In that run the same test measured the two
keystroke-to-page rows at 66 ms (median) and 77 ms (95th percentile). The
hour of typing is 12,000 key presses 5 ms apart with new paragraphs and
deletions. The process memory is the resident memory of the page's process,
which holds the typesetter; it was 535 MB before, 754 MB halfway and 650 MB
after. Opening the 1 MiB project from the server has one main-thread task of
97 ms; the target of no task of 50 ms holds for
typing, not yet for opening.

To reproduce:

```
node scripts/build-wasm.mjs
cd web && bun install --frozen-lockfile && bun run build && cd ..
cargo build --release -p nisaba-server
node web/bench/measure.mjs target/release/nisaba
DPR=2 node web/bench/measure.mjs target/release/nisaba
cargo test -p nisaba-server
```

## 12. Out of scope

- Running more than one server process for one data directory, replication
  and high availability.
- Postgres, object storage, an external identity provider as a requirement, a
  reverse proxy as a requirement.
- Organizations and multi-tenancy.
- Sending email.
- DOCX import. DOCX export is not in the first version; it comes through
  [tabellion](https://github.com/nebu-tools/tabellion) once tabellion has a
  release.
- LaTeX and Markdown as source formats.
- Search across projects on the server.
- Trimming old history.
- End-to-end encryption.
- Editing on phones. Phones can read, preview and comment.
- Signing in for the first time while offline.
- A plugin system.

## 13. Build order

- N2: `nisaba-server` is complete: accounts and sessions, projects, members,
  rooms, compaction, backup, export, static files and the generated API types.
- N3: the web client core: the sync client, the device log, the save states,
  the preview worker and page view, the workspace shell, and the setup,
  sign-in and projects screens.
- N4: tracked changes and comments: the marks, the commenter check on the
  server and the review panel.
- N5: references through pinakes: the panel, import, duplicates,
  `references.yml` and `@` completion.
- N6: assets, fonts and the package cache, with the administration screen.
- N7: checkpoints, history and restore.
- N8: invitations, roles and OIDC.
- N9: the project archive and close code 4409.
- N10: the preview text layer and the jumps between source and preview.
- N11: end-to-end tests of the whole product, and the performance table as a
  CI check.

## 14. Running the server

### Commands

| Command | Does |
|---|---|
| `nisaba serve` | runs the server |
| `nisaba check` | prints every setting, checks that the server could start with them (the public address, the data directory, the fonts), says whether exports are sandboxed and whether the client is built in; exits with 1 when something would stop the server |
| `nisaba setup --email E [--name N]` | makes the first account (section 6) |
| `nisaba backup DEST` | copies the data directory while the server runs (section 2) |
| `nisaba restore BACKUP` | copies a backup into an empty data directory (section 2) |
| `nisaba packages add SPEC...` | fills the package cache (section 8) |
| `nisaba api` | prints `api/openapi.json` |
| `nisaba help`, `nisaba version` | |

The hidden command `__export` is the export child (section 8).

### Settings

Every setting has a key, and can be given in a TOML file, in the
environment, or on the command line; each later one wins. The key
`export.memory_mb` is `memory_mb` under `[export]` in the file,
`NISABA_EXPORT_MEMORY_MB` in the environment and `--export-memory-mb` on the
command line. `--config FILE` or `NISABA_CONFIG` names the file. An unknown
key in the file or an unknown flag is an error, so a typo does not pass
unseen. `nisaba help` lists every setting.

| Key | Flag | Default |
|---|---|---|
| `data` | `--data` | `nisaba-data` |
| `listen` | `--listen` | `127.0.0.1:8080` |
| `public_url` | `--public-url` | the listen address, when it is loopback |
| `allow_insecure_http` | `--allow-insecure-http` | off |
| `log_format` | `--log-format` | `text`; or `json` |
| `export.memory_mb`, `export.seconds`, `export.parallel`, `export.queue` | `--export-...` | 1024, 60, 2, 8 (section 8) |
| `export.allow_unsandboxed` | `--allow-unsandboxed-export` | off |
| `sync.transfer_mb` | `--sync-transfer-mb` | 256 (section 4) |
| `packages.download` | `--no-package-downloads` turns it off | on |
| `packages.registry` | `--package-registry` | `https://packages.typst.org` |
| `passwords.memory_kib`, `passwords.iterations` | `--password-...` | 19456, 2 (section 6) |

### Logs

The server writes its log to standard error, as text or as one JSON object
per line. `RUST_LOG` picks the level; the default is `info`. A request is
logged by its method and path, without the query, at `debug` level, and at
`warn` when the server failed it. People are logged by their account id.
No log line holds a password, a session token, an email address, a file
name from a query, or document text; an export child's output may quote the
document, so a failed export is logged only as failed. The test
`the_logs_hold_no_private_data` checks this at the most detailed level.

### Health

`GET /api/health` answers 200 with `"status": "ok"` while the server can read
its database, and 503 with `failing` when it cannot or `stopping` while it
stops, so a load balancer stops sending it requests. It also says whether
the client is built in and whether exports are sandboxed. It needs no
session.

### Stopping

On `SIGTERM` or Ctrl-C the server stops taking connections, answers the
health check with 503, ends every export (section 8), and closes each sync
socket with 1012 after the frame it is on, so an update that has arrived is
written and acknowledged. It waits at most 5 s for open requests and
sockets, then for each room to finish the write or compaction it is in,
then folds the write-ahead log into the database file
(`PRAGMA wal_checkpoint(TRUNCATE)`), and exits with 0. The test
`stopping_finishes_the_writes_it_has` sends 40 updates, stops the server
at once, and checks the close code, the exit status, the empty log and that
every acknowledged update is saved.
