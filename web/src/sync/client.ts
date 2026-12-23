import { LoroDoc, VersionVector } from "loro-crdt"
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
  changes: "unknown" | "saving" | "saved" | "unsent"
  /** When the oldest change that is not acknowledged was made, in ms. */
  pendingSince: number | undefined
}

const HEARTBEAT_MS = 20_000
/** The server answers every heartbeat. Silence this long means the connection is dead. */
const SILENCE_MS = 45_000
/** WebSocket.OPEN, which not every test runtime defines. */
const OPEN = 1
/** Malformed-frame failures in a row before the client gives up. */
const MALFORMED_LIMIT = 3
const BACKOFF_START_MS = 500
const BACKOFF_MAX_MS = 30_000
/** Maximum time to wait for `/api/session` account verification before backing off. */
export const VERIFY_TIMEOUT_MS = 10_000

export interface ClientHost {
  refreshProject?(): Promise<"removed" | "replaced" | "unreachable" | "write" | "read">
  socket(epoch?: string): WebSocket
  setTimeout(f: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  now(): number
  verifyAccount?(): Promise<"match" | "mismatch" | "unreachable">
}
// Sync grants and project member lists namespace guest authors separately from accounts.
export const guestAuthor = (id: string) => `guest:${id}`

export function browserHost(user: string, project: string): ClientHost {
  return {
    socket: (epoch?: string) => {
      const base = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/sync/${encodeURIComponent(project)}`
      return new WebSocket(epoch ? `${base}?epoch=${encodeURIComponent(epoch)}` : base)
    },
    setTimeout: (f, ms) => setTimeout(f, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    now: () => Date.now(),
    verifyAccount: async () => {
      const controller = typeof AbortController === "function" ? new AbortController() : undefined
      const timer = controller ? setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS) : undefined
      try {
        const res = await fetch("/api/session", { cache: "no-store", signal: controller?.signal ?? null })
        if (res.status === 401) return "mismatch"
        if (!res.ok) return "unreachable"
        const data = (await res.json()) as { user?: { id?: string } | null; guest?: { id: string; project_id: string } | null }
        return data.user?.id === user || (data.guest?.project_id === project && guestAuthor(data.guest.id) === user) ? "match" : "mismatch"
      } catch {
        return "unreachable"
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    },
  }
}
const BUSY: number[] = [Close.tryAgain, Close.tooSlow, Close.timedOut, Close.full, Close.serverError]

export class SyncClient {
  readonly doc = new LoroDoc()
  readonly loaded: Promise<void>
  private ready!: () => void
  /** The newest version vector the server sent. It outlives a connection. */
  private acked: VersionVector | undefined
  /** True between a Welcome and the close of its socket. */
  private welcomed = false
  private ws: WebSocket | undefined
  private retry = 0
  private malformed = 0
  private link: Link = { kind: "connecting" }
  private access: "write" | "read"
  private demoted = false
  private pendingSince: number | undefined
  private heartbeat: unknown
  private retryTimer: unknown
  private lastHeard = 0
  private connectSeq = 0
  private stopped = false
  private epoch: string | undefined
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

  private inFlight = false
  private unsubscribe?: () => void
  start(epoch: string) {
    if (this.unsubscribe || this.stopped) return
    this.epoch = epoch
    this.unsubscribe = this.doc.subscribeLocalUpdates(() => {
      this.pendingSince ??= this.host.now()
      this.flush()
      this.emit()
    })
    this.connect()
  }
  stop() {
    this.stopped = true
    this.unsubscribe?.()
    this.host.clearTimeout(this.retryTimer)
    this.host.clearTimeout(this.heartbeat)
    if (this.ws) this.ws.onmessage = this.ws.onopen = this.ws.onclose = null
    this.ws?.close()
    this.ws = undefined
    this.welcomed = false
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
    const canSend = this.welcomed && this.access === "write"
    const writable = this.access === "write" && !this.demoted && this.acked !== undefined && this.link.kind !== "ended"
    const pending = this.pending()
    return {
      link: this.link,
      access: writable ? "write" : "read",
      demoted: this.demoted,
      pendingSince: this.pendingSince,
      changes: pending === undefined ? "unknown" : pending ? (canSend ? "saving" : "unsent") : "saved",
    }
  }
  recoveryCopy() {
    return this.doc.export({ mode: "snapshot" })
  }
  setAccess(access: "read" | "write") {
    this.access = access
    this.demoted = access === "read"
    this.flush()
    this.emit()
  }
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
    if (this.inFlight) return
    this.inFlight = true
    this.send({ type: "update", update: this.doc.export({ mode: "update", from: this.acked }) })
  }
  private end(why: Extract<Link, { kind: "ended" }>["why"], reason: string): void {
    this.link = { kind: "ended", why, reason }
    this.emit()
  }

  private async connect() {
    const seq = ++this.connectSeq
    const account = await this.host.verifyAccount?.()
    if (this.stopped || seq !== this.connectSeq) return
    if (account === "mismatch") return this.end("signed-out", "Account changed")
    if (account === "unreachable") return this.scheduleReconnect(Close.lost)
    if (this.host.refreshProject) {
      const access = await this.host.refreshProject()
      if (this.stopped || seq !== this.connectSeq) return
      if (access === "removed" || access === "replaced") return this.end(access, "Project unavailable")
      if (access === "unreachable") return this.scheduleReconnect(Close.lost)
      if (!this.demoted) this.access = access
    }
    try {
      this.openSocket()
    } catch {
      this.scheduleReconnect(Close.lost)
    }
  }
  private openSocket(): void {
    if (this.stopped) return
    const ws = this.host.socket(this.epoch)
    const parts = new Assembler()
    ws.binaryType = "arraybuffer"
    this.ws = ws
    ws.onopen = () => {
      if (this.ws !== ws) return
      const version = this.doc.oplogVersion()
      this.send({ type: "hello", protocol: PROTOCOL, version: version.length() === 0 ? new Uint8Array() : version.encode() })
      this.lastHeard = this.host.now()
      this.beat(ws)
    }
    ws.onmessage = (event) => {
      if (this.ws !== ws) return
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
    if (this.ws !== ws) return
    this.host.clearTimeout(this.heartbeat)
    this.ws = undefined
    this.welcomed = false
    this.inFlight = false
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
        this.inFlight = false
        this.flush()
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
  }
}
