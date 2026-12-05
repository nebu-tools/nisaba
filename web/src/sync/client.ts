/**
 * The sync client: one Loro document per open project, kept on this device
 * and on the server.
 *
 * Rules:
 * - Every change, local or remote, goes to the device log as it happens.
 * - A change is saved when a version vector the server sent in Welcome or
 *   Ack includes it. The server sends those only for durable updates. An
 *   update the server passes on from another client is durable too.
 * - On every connect the client sends what the server lacks, computed from
 *   the server's version vector in Welcome, never from a send queue.
 * - Frames longer than a part go in parts, both ways (frames.ts).
 * - No text reaches the server by any other way. There is no save request
 *   and so no save conflict: the document merges.
 *
 * The client reports one `SyncStatus`. It answers two separate questions:
 * what the connection does (`link`), and where the person's changes are
 * (`changes`). status.ts turns it into the words on screen.
 */
import { LoroDoc, VersionVector } from "loro-crdt"
import { DeviceLog, EpochMismatchError } from "./device-log"
import { Assembler, Close, PROTOCOL, split, type Frame } from "./frames"
import { configureTextStyles } from "./review"

export type Link =
  /** The first connection of this visit has not been welcomed yet. */
  | { kind: "connecting" }
  | { kind: "live" }
  /**
   * The connection ended and the client tries again at `retryAt`.
   * `network`: lost, or never made. `restarting`: the server said it stops
   * (1012). `busy`: the server said to try again later (1013, 4002, 4008,
   * 4029, 4500).
   */
  | { kind: "reconnecting"; cause: "network" | "restarting" | "busy"; retryAt: number }
  /**
   * The client stopped and will not connect again in this visit.
   * `signed-out`: 4401. `removed`: 4004. `full`: 4130. `failed`: three
   * malformed frames in a row. `updated`: 4400. `replaced`: 4409. `reason`
   * is the server's sentence, when it sent one.
   */
  | { kind: "ended"; why: "signed-out" | "removed" | "full" | "failed" | "updated" | "replaced"; reason: string }

export interface SyncStatus {
  link: Link
  /** Whether this client sends its changes. A viewer reads. */
  access: "write" | "read"
  /** The server refused a change or took writing away (4003) during this visit. */
  demoted: boolean
  /**
   * - saved: the server acknowledged every local change.
   * - saving: connected, and some changes are not acknowledged yet.
   * - kept: some changes are not on the server; they are in IndexedDB.
   * - unsafe: some changes exist only in memory, because IndexedDB failed.
   * - unknown: before the first Welcome of a visit, the client cannot tell.
   */
  changes: "saved" | "saving" | "kept" | "unsafe" | "unknown"
  /** When the oldest change that is not acknowledged was made, in ms. */
  pendingSince: number | undefined
}

const HEARTBEAT_MS = 20_000
/** The server answers every heartbeat. Silence this long means the connection is dead. */
const SILENCE_MS = 45_000
/** WebSocket.OPEN, which not every test runtime defines. */
const OPEN = 1
/** Device log entries appended before they are replaced by one snapshot. */
export const COMPACT_AFTER = 50
/** Malformed-frame failures in a row before the client gives up. */
const MALFORMED_LIMIT = 3
const BACKOFF_START_MS = 500
const BACKOFF_MAX_MS = 30_000
/** Maximum time to wait for `/api/session` account verification before backing off. */
export const VERIFY_TIMEOUT_MS = 10_000

/** What the client needs from the browser. Tests pass their own. */
export interface ClientHost {
  openLog(): Promise<DeviceLog>
  socket(epoch?: string): WebSocket
  setTimeout(f: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  now(): number
  /** Runs `f` when the main thread has time; compaction waits for that. */
  idle(f: () => void): void
  /** Verifies that the active browser session still matches this client's account before opening a socket. */
  verifyAccount?(): Promise<"match" | "mismatch" | "unreachable">
  /** Fetches the project's current epoch when the device log has none yet. */
  fetchEpoch?(): Promise<{ kind: "epoch"; epoch: string } | { kind: "not-found" } | { kind: "unreachable" }>
}

export function browserHost(user: string, project: string): ClientHost {
  return {
    openLog: () => DeviceLog.open(user, project),
    socket: (epoch?: string) => {
      const base = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/sync/${encodeURIComponent(project)}`
      return new WebSocket(epoch ? `${base}?epoch=${encodeURIComponent(epoch)}` : base)
    },
    setTimeout: (f, ms) => setTimeout(f, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    now: () => Date.now(),
    idle: (f) => (typeof requestIdleCallback === "function" ? requestIdleCallback(f, { timeout: 2_000 }) : setTimeout(f, 200)),
    verifyAccount: async () => {
      const controller = typeof AbortController === "function" ? new AbortController() : undefined
      const timer = controller ? setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS) : undefined
      try {
        const res = await fetch("/api/session", { cache: "no-store", signal: controller?.signal ?? null })
        if (res.status === 401) return "mismatch"
        if (!res.ok) return "unreachable"
        const data = (await res.json()) as { user?: { id?: string } | null }
        return data.user?.id === user ? "match" : "mismatch"
      } catch {
        return "unreachable"
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    },
    fetchEpoch: async () => {
      const controller = typeof AbortController === "function" ? new AbortController() : undefined
      const timer = controller ? setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS) : undefined
      try {
        const res = await fetch(`/api/projects/${encodeURIComponent(project)}`, {
          cache: "no-store",
          signal: controller?.signal ?? null,
        })
        if (res.status === 404) return { kind: "not-found" }
        if (!res.ok) return { kind: "unreachable" }
        const data = (await res.json()) as { epoch?: string }
        return data.epoch ? { kind: "epoch", epoch: data.epoch } : { kind: "unreachable" }
      } catch {
        return { kind: "unreachable" }
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    },
  }
}

/** Which close codes mean "try again later", and which mean the server restarts. */
const BUSY: number[] = [Close.tryAgain, Close.tooSlow, Close.timedOut, Close.full, Close.serverError]

export class SyncClient {
  readonly doc = new LoroDoc()
  /** Resolves when the document has content, from this device or the server. */
  readonly loaded: Promise<void>
  /** The device log, for the list of held projects. Undefined when IndexedDB is unavailable. */
  device: DeviceLog | undefined
  private ready!: () => void
  /** The newest version vector the server sent. It outlives a connection. */
  private acked: VersionVector | undefined
  /** True between a Welcome and the close of its socket. */
  private welcomed = false
  private ws: WebSocket | undefined
  private pendingWrites = 0
  private writeFailed = false
  private appended = 0
  private compacting = false
  private compactPlanned = false
  /** The device log keys this client read at start. With the entries it wrote itself, these are the ones it holds. */
  private readonly read = new Set<IDBValidKey>()
  private retry = 0
  private malformed = 0
  private link: Link = { kind: "connecting" }
  private access: "write" | "read"
  private demoted = false
  private pendingSince: number | undefined
  private heartbeat: unknown
  private retryTimer: unknown
  private verifyTimer: unknown
  private lastHeard = 0
  private connectSeq = 0
  private stopped = false
  private prepared = false
  private unboundCache = false
  private epoch: string | undefined
  private epochPersisted = false
  private readonly listeners = new Set<(status: SyncStatus) => void>()
  private readonly presenceListeners = new Set<(state: Uint8Array) => void>()

  constructor(
    private readonly host: ClientHost,
    access: "write" | "read" = "write",
  ) {
    configureTextStyles(this.doc)
    this.access = access
    this.loaded = new Promise((resolve) => (this.ready = resolve))
  }

  /**
   * Opens the device log, loads any cached blobs into `doc`, and returns the
   * stored epoch if this device already holds one. Safe to call before
   * `start()`; `start()` also calls it if it has not run yet.
   */
  async prepare(): Promise<string | undefined> {
    if (this.prepared) return this.epoch
    this.prepared = true
    try {
      this.device = await this.host.openLog()
      const { keys, blobs, epoch: storedEpoch } = await this.device.load()
      if (storedEpoch) {
        this.epoch = storedEpoch
        this.epochPersisted = true
      }
      for (const key of keys) this.read.add(key)
      if (blobs.length > 0) {
        this.doc.importBatch(blobs)
        if (!storedEpoch) {
          // Nonempty cache without a recorded epoch (legacy pre-epoch copy):
          // keep local text readable for recovery, never silently bind it to a
          // new server epoch.
          this.unboundCache = true
          this.ready()
          return undefined
        }
        if (blobs.length > COMPACT_AFTER) await this.compact(this.device)
        this.ready()
      }
    } catch {
      this.device = undefined
    }
    return this.epoch
  }

  /**
   * Starts syncing. When the device log already holds a stored epoch, that
   * epoch is always used and `expectedEpoch` is ignored. Nonempty caches
   * without a stored epoch enter explicit recovery (`replaced`) instead of
   * adopting `expectedEpoch`. Otherwise `expectedEpoch` (fetched from
   * `project_get`) is sent as `?epoch=` and persisted to the device log only
   * after the server accepts it in `Welcome`.
   */
  async start(expectedEpoch?: string): Promise<void> {
    if (!this.prepared) await this.prepare()
    if (this.stopped) return
    if (this.unboundCache) {
      this.end(
        "replaced",
        "this device holds a local copy from an earlier version without a project epoch; download any unsent changes and reload",
      )
      return
    }
    if (!this.epoch && expectedEpoch) {
      this.epoch = expectedEpoch
      this.epochPersisted = false
    }
    this.doc.subscribeLocalUpdates((update) => {
      this.pendingSince ??= this.host.now()
      this.keep(update)
      if (this.welcomed && this.access === "write") this.send({ type: "update", update })
      this.emit()
    })
    this.connect()
  }

  /** Ends the client: closes the socket and the device log. The document stays readable. */
  stop(): void {
    this.stopped = true
    this.host.clearTimeout(this.retryTimer)
    this.host.clearTimeout(this.heartbeat)
    this.host.clearTimeout(this.verifyTimer)
    const ws = this.ws
    this.ws = undefined
    if (ws) {
      ws.onclose = ws.onmessage = ws.onopen = null
      ws.close(Close.normal)
    }
    this.listeners.clear()
    this.presenceListeners.clear()
  }

  /** Calls `listener` now and on every change of the status. */
  subscribe(listener: (status: SyncStatus) => void): () => void {
    this.listeners.add(listener)
    listener(this.status())
    return () => this.listeners.delete(listener)
  }

  /** Calls `listener` with each Presence frame of another client. */
  onPresence(listener: (state: Uint8Array) => void): () => void {
    this.presenceListeners.add(listener)
    return () => this.presenceListeners.delete(listener)
  }

  sendPresence(state: Uint8Array): void {
    if (this.welcomed) this.send({ type: "presence", state })
  }

  /** True when a local change is not acknowledged. Undefined before the server has said what it holds. */
  private pending(): boolean | undefined {
    if (!this.acked) return undefined
    const cmp = this.doc.oplogVersion().compare(this.acked)
    return !(cmp === 0 || cmp === -1)
  }

  status(): SyncStatus {
    const pending = this.pending()
    let changes: SyncStatus["changes"]
    const onDevice = this.device !== undefined && !this.writeFailed
    // Before the server has said what it holds, only a change made in this
    // visit is known to be unsent.
    const edited = pending ?? this.pendingSince !== undefined
    if (pending === false) changes = "saved"
    else if (edited && !onDevice) changes = "unsafe"
    else if (pending === undefined && !edited && (this.link.kind === "connecting" || !onDevice)) changes = "unknown"
    else changes = this.link.kind === "live" && this.access === "write" ? "saving" : "kept"
    return {
      link: this.link,
      access: this.access,
      demoted: this.demoted,
      changes,
      pendingSince: changes === "saved" ? undefined : this.pendingSince,
    }
  }

  /** True while some change exists only in memory, so closing the page would lose it. */
  get unprotected(): boolean {
    return this.pending() !== false && (this.pendingWrites > 0 || this.status().changes === "unsafe")
  }

  /**
   * Sets whether this client sends its changes. The workspace calls it with
   * the person's role. Going back to "write" sends what the server lacks.
   */
  setAccess(access: "write" | "read"): void {
    if (access === this.access) return
    this.access = access
    if (access === "write") {
      this.demoted = false
      this.flush()
    }
    this.emit()
  }

  /** Connects now instead of at the end of the backoff. */
  retryNow(): void {
    if (this.link.kind !== "reconnecting" || this.stopped) return
    this.host.clearTimeout(this.retryTimer)
    this.connect()
  }

  private emit(): void {
    if (this.pending() === false) this.pendingSince = undefined
    const status = this.status()
    for (const listener of this.listeners) listener(status)
  }

  private send(frame: Frame): void {
    const ws = this.ws
    if (ws?.readyState !== OPEN) return
    for (const message of split(frame)) ws.send(message)
  }

  /** Sends every change the server lacks, as one update. */
  private flush(): void {
    if (!this.welcomed || this.access !== "write" || !this.acked || this.pending() !== true) return
    this.send({ type: "update", update: this.doc.export({ mode: "update", from: this.acked }) })
  }

  private handleEpochMismatch(): void {
    if (this.stopped || (this.link.kind === "ended" && this.link.why === "replaced")) return
    this.host.clearTimeout(this.retryTimer)
    this.host.clearTimeout(this.heartbeat)
    this.host.clearTimeout(this.verifyTimer)
    const ws = this.ws
    this.ws = undefined
    this.welcomed = false
    if (ws) {
      ws.onclose = ws.onmessage = ws.onopen = null
      ws.close(Close.normal)
    }
    this.end("replaced", "this project was replaced in another tab")
  }

  private keep(update: Uint8Array): void {
    const device = this.device
    if (!device) return
    if (this.link.kind === "ended" && this.link.why === "replaced") return
    this.pendingWrites++
    device
      .append(update, this.epoch)
      .then(() => {
        this.appended++
        this.compactWhenDue(device)
      })
      .catch((error) => {
        if (error instanceof EpochMismatchError) this.handleEpochMismatch()
        else this.writeFailed = true
      })
      .finally(() => {
        this.pendingWrites--
        this.emit()
      })
  }

  /** Plans a compaction for when the main thread is idle, if enough entries have been appended and none runs. */
  private compactWhenDue(device: DeviceLog): void {
    if (this.appended < COMPACT_AFTER || this.compacting || this.compactPlanned || this.stopped) return
    this.compactPlanned = true
    this.host.idle(() => {
      this.compactPlanned = false
      void this.compact(device)
    })
  }

  /**
   * Replaces the entries in the log with one snapshot. An entry this client
   * neither wrote nor read at start comes from another tab; it is imported
   * first, so the snapshot holds it. An entry written while this runs stays
   * in the log.
   */
  private async compact(device: DeviceLog): Promise<void> {
    if (this.compacting || this.stopped) return
    if (this.link.kind === "ended" && this.link.why === "replaced") return
    this.compacting = true
    try {
      const { keys, blobs, own } = await device.load(this.epoch)
      // Entries appended from here on count toward the next round.
      this.appended = 0
      const foreign = blobs.filter((_, i) => !own[i] && !this.read.has(keys[i]!))
      if (foreign.length > 0) {
        this.doc.importBatch(foreign)
        if (this.pending() !== false) this.pendingSince ??= this.host.now()
        this.flush()
        this.emit()
      }
      await device.compact(keys, this.doc.export({ mode: "snapshot" }), this.epoch)
      this.read.clear()
    } catch (error) {
      if (error instanceof EpochMismatchError) {
        this.handleEpochMismatch()
        return
      }
      // The entries stay; the next round, 50 entries on, tries again.
      this.appended = 0
      console.warn("The device log could not be compacted:", error)
    } finally {
      this.compacting = false
      // Entries that arrived while this ran may already be enough for the next round.
      this.compactWhenDue(device)
    }
  }

  private end(why: Extract<Link, { kind: "ended" }>["why"], reason: string): void {
    this.link = { kind: "ended", why, reason }
    this.emit()
  }

  private connect(): void {
    if (this.stopped) return
    this.host.clearTimeout(this.verifyTimer)
    const seq = ++this.connectSeq
    if (this.host.verifyAccount || (!this.epoch && this.host.fetchEpoch)) {
      void this.verifyAndConnect(seq)
      return
    }
    this.openSocket()
  }

  private async verifyAndConnect(seq: number): Promise<void> {
    if (this.host.verifyAccount) {
      let timer: unknown
      const result = await Promise.race([
        this.host.verifyAccount().catch(() => "unreachable" as const),
        new Promise<"unreachable">((resolve) => {
          timer = this.host.setTimeout(() => resolve("unreachable"), VERIFY_TIMEOUT_MS)
          this.verifyTimer = timer
        }),
      ]).finally(() => {
        this.host.clearTimeout(timer)
        if (this.verifyTimer === timer) this.verifyTimer = undefined
      })
      if (this.stopped || seq !== this.connectSeq) return
      if (result === "mismatch") {
        this.end("signed-out", "another account is signed in")
        return
      }
      if (result === "unreachable") {
        this.scheduleReconnect(Close.lost)
        return
      }
    }
    if (!this.epoch && this.host.fetchEpoch) {
      let timer: unknown
      const fetched = await Promise.race([
        this.host.fetchEpoch().catch(() => ({ kind: "unreachable" as const })),
        new Promise<{ kind: "unreachable" }>((resolve) => {
          timer = this.host.setTimeout(() => resolve({ kind: "unreachable" }), VERIFY_TIMEOUT_MS)
          this.verifyTimer = timer
        }),
      ]).finally(() => {
        this.host.clearTimeout(timer)
        if (this.verifyTimer === timer) this.verifyTimer = undefined
      })
      if (this.stopped || seq !== this.connectSeq) return
      if (fetched.kind === "unreachable") {
        this.scheduleReconnect(Close.lost)
        return
      }
      if (fetched.kind === "epoch") {
        this.epoch = fetched.epoch
        this.epochPersisted = false
      }
    }
    this.openSocket()
  }

  private openSocket(): void {
    if (this.stopped) return
    const ws = this.host.socket(this.epoch)
    const parts = new Assembler()
    ws.binaryType = "arraybuffer"
    this.ws = ws
    ws.onopen = () => {
      const version = this.doc.oplogVersion()
      this.send({ type: "hello", protocol: PROTOCOL, version: version.length() === 0 ? new Uint8Array() : version.encode() })
      this.lastHeard = this.host.now()
      this.beat(ws)
    }
    ws.onmessage = (event) => {
      this.lastHeard = this.host.now()
      try {
        const frame = parts.push(new Uint8Array(event.data as ArrayBuffer))
        if (frame) this.receive(frame)
      } catch {
        // A frame that does not decode, or an update Loro refuses.
        ws.close(Close.malformed, "malformed frame")
      }
    }
    ws.onclose = (event) => this.closed(ws, event.code, event.reason)
  }

  /** Sends a heartbeat every 20 s and gives up on a connection that has been silent too long. */
  private beat(ws: WebSocket): void {
    this.host.clearTimeout(this.heartbeat)
    this.heartbeat = this.host.setTimeout(() => {
      if (this.ws !== ws) return
      if (this.host.now() - this.lastHeard > SILENCE_MS) {
        ws.onclose = ws.onmessage = ws.onopen = null
        ws.close()
        return this.closed(ws, Close.lost, "")
      }
      this.send({ type: "heartbeat" })
      this.beat(ws)
    }, HEARTBEAT_MS)
  }

  private closed(ws: WebSocket, code: number, reason: string): void {
    this.host.clearTimeout(this.heartbeat)
    if (this.ws !== ws) return
    this.ws = undefined
    this.welcomed = false
    if (this.stopped) return
    if (code === Close.malformed) this.malformed++
    if (this.malformed >= MALFORMED_LIMIT) return this.end("failed", reason)
    switch (code) {
      case Close.version:
        return this.end("updated", reason)
      case Close.tooLarge:
        return this.end("full", reason)
      case Close.notFound:
        return this.end("removed", reason)
      case Close.signedOut:
        return this.end("signed-out", reason)
      case Close.replaced:
        return this.end("replaced", reason)
      case Close.forbidden:
        // The role no longer allows writing. Read on; the changes stay here.
        this.access = "read"
        this.demoted = true
        this.retry = 0
        break
    }
    this.scheduleReconnect(code)
  }

  private scheduleReconnect(code: number): void {
    // A try that fails while the server restarts, or is busy, does not change why the client is away.
    const now = code === Close.restarting ? "restarting" : BUSY.includes(code) ? "busy" : "network"
    const cause = now === "network" && this.link.kind === "reconnecting" ? this.link.cause : now
    const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_START_MS * 2 ** this.retry++) * (0.5 + Math.random())
    this.link = { kind: "reconnecting", cause, retryAt: this.host.now() + delay }
    this.emit()
    this.retryTimer = this.host.setTimeout(() => this.connect(), delay)
  }

  private receive(frame: Frame): void {
    switch (frame.type) {
      case "welcome": {
        if (this.epoch && !this.epochPersisted && this.device) {
          this.epochPersisted = true
          void this.device.setEpoch(this.epoch).catch((error) => {
            this.epochPersisted = false
            if (error instanceof EpochMismatchError) this.handleEpochMismatch()
          })
        }
        if (frame.catchUp.length > 0) this.importRemote(frame.catchUp)
        this.acked = VersionVector.decode(frame.version)
        this.welcomed = true
        this.link = { kind: "live" }
        this.ready()
        // Only a connection that got somewhere ends the backoff: one the
        // server closes again (1013, 4008) waits longer each time.
        if (this.pending() === false || this.access === "read") this.retry = 0
        this.flush()
        break
      }
      case "update": {
        // The server writes an update before it sends it on, so what arrives here is saved.
        // Without this credit, text from someone else would look like an unsent change until the next Ack.
        const before = this.doc.oplogVersion()
        this.importRemote(frame.update)
        if (this.acked) {
          for (const [peer, end] of this.doc.oplogVersion().toJSON()) {
            if (end > (before.get(peer) ?? 0) && end > (this.acked.get(peer) ?? 0)) this.acked.setEnd({ peer, counter: end })
          }
        }
        break
      }
      case "ack":
        this.acked = VersionVector.decode(frame.version)
        this.malformed = 0
        this.retry = 0
        break
      case "presence":
        for (const listener of this.presenceListeners) listener(frame.state)
        return
      case "heartbeat":
        return
      case "hello":
      case "begin":
      case "part":
        break
    }
    this.emit()
  }

  private importRemote(update: Uint8Array): void {
    this.doc.import(update)
    this.keep(update)
  }
}
