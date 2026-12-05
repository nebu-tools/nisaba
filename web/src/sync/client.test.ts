import { LoroDoc } from "loro-crdt/nodejs"
import { describe, expect, it, vi } from "vitest"
import { browserHost, COMPACT_AFTER, SyncClient, VERIFY_TIMEOUT_MS, type ClientHost, type SyncStatus } from "./client"
import { EpochMismatchError, type DeviceLog } from "./device-log"
import { Assembler, Close, PART, encode, split, type Frame } from "./frames"

// The browser build of Loro loads its WASM with fetch; Node uses its own.
vi.mock("../loro", () => import("loro-crdt/nodejs"))

/** A socket the test drives by hand. */
class FakeSocket {
  readyState = 0
  binaryType = ""
  sent: Uint8Array[] = []
  onopen: (() => void) | null = null
  onmessage: ((e: { data: ArrayBuffer }) => void) | null = null
  onclose: ((e: { code: number; reason: string }) => void) | null = null
  open(): void {
    this.readyState = 1
    this.onopen?.()
  }
  send(m: Uint8Array): void {
    this.sent.push(m.slice())
  }
  deliver(m: Uint8Array): void {
    const copy = m.slice()
    this.onmessage?.({ data: copy.buffer })
  }
  frame(f: Frame): void {
    for (const m of split(f)) this.deliver(m)
  }
  close(code: number, reason = ""): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.({ code, reason })
  }
  /** What the client sent, put back together. */
  frames(): Frame[] {
    const parts = new Assembler()
    return this.sent.map((m) => parts.push(m)).filter((f): f is Frame => f !== undefined)
  }
}

class FakeLog {
  rows = new Map<number, { bytes: Uint8Array; epoch?: string }>()
  next = 0
  compactions = 0
  epoch: string | undefined
  name = ""
  role = "viewer"
  /** Keys of entries another tab wrote. */
  foreign = new Set<number>()
  getEpoch(): Promise<string | undefined> {
    return Promise.resolve(this.epoch)
  }
  setEpoch(epoch: string): Promise<void> {
    if (!epoch) return Promise.resolve()
    if (this.epoch) {
      if (this.epoch !== epoch) return Promise.reject(new EpochMismatchError())
      return Promise.resolve()
    }
    if (this.rows.size > 0) return Promise.reject(new EpochMismatchError())
    this.epoch = epoch
    return Promise.resolve()
  }
  noteOpened(name: string, role: string): Promise<void> {
    this.name = name
    this.role = role
    return Promise.resolve()
  }
  load(expectedEpoch?: string): Promise<{ keys: IDBValidKey[]; blobs: Uint8Array[]; own: boolean[]; epoch: string | undefined }> {
    if (expectedEpoch !== undefined && this.epoch !== expectedEpoch) {
      return Promise.reject(new EpochMismatchError())
    }
    const keys: number[] = []
    const blobs: Uint8Array[] = []
    for (const [k, row] of this.rows.entries()) {
      if (expectedEpoch !== undefined && row.epoch !== undefined && row.epoch !== expectedEpoch) continue
      keys.push(k)
      blobs.push(row.bytes)
    }
    return Promise.resolve({ keys, blobs, own: keys.map((k) => !this.foreign.has(k)), epoch: this.epoch })
  }
  /** Set to make every write fail, as a full or broken IndexedDB does. */
  broken = false
  append(b: Uint8Array, expectedEpoch?: string): Promise<IDBValidKey> {
    if (this.broken) return Promise.reject(new Error("quota exceeded"))
    if (expectedEpoch !== undefined && this.epoch !== expectedEpoch) {
      return Promise.reject(new EpochMismatchError())
    }
    this.rows.set(this.next, { bytes: b.slice(), ...(expectedEpoch !== undefined ? { epoch: expectedEpoch } : {}) })
    return Promise.resolve(this.next++)
  }
  compact(keys: IDBValidKey[], snapshot: Uint8Array, expectedEpoch?: string): Promise<IDBValidKey> {
    if (expectedEpoch !== undefined && this.epoch !== expectedEpoch) {
      return Promise.reject(new EpochMismatchError())
    }
    for (const k of keys) this.rows.delete(k as number)
    this.rows.set(this.next, { bytes: snapshot, ...(expectedEpoch !== undefined ? { epoch: expectedEpoch } : {}) })
    this.compactions++
    return Promise.resolve(this.next++)
  }
  forget(): Promise<void> {
    this.rows.clear()
    this.epoch = undefined
    return Promise.resolve()
  }
}

function setup(options: { access?: "write" | "read"; log?: FakeLog | null; verifyAccount?: ClientHost["verifyAccount"] } = {}): {
  client: SyncClient
  sockets: FakeSocket[]
  epochs: (string | undefined)[]
  log: FakeLog
  statuses: SyncStatus[]
  /** Runs the pending reconnect timer. */
  reconnect: () => void
  /** Runs the pending heartbeat timer. */
  beat: () => void
  delays: number[]
  clock: { now: number }
} {
  const sockets: FakeSocket[] = []
  const epochs: (string | undefined)[] = []
  const log = options.log ?? new FakeLog()
  const delays: number[] = []
  const clock = { now: 1_000_000 }
  const timers = new Map<number, { f: () => void; ms: number }>()
  let nextTimer = 0
  const host: ClientHost = {
    openLog: () => (options.log === null ? Promise.reject(new Error("IndexedDB is off")) : Promise.resolve(log as unknown as DeviceLog)),
    socket: (epoch?: string) => {
      const s = new FakeSocket()
      sockets.push(s)
      epochs.push(epoch)
      return s as unknown as WebSocket
    },
    setTimeout: (f, ms) => {
      // The heartbeat is the only 20 s timer; every other timer is a reconnect.
      if (ms !== 20_000) delays.push(ms)
      timers.set(++nextTimer, { f, ms })
      return nextTimer
    },
    clearTimeout: (handle) => void timers.delete(handle as number),
    now: () => clock.now,
    idle: (f) => f(),
    ...(options.verifyAccount ? { verifyAccount: options.verifyAccount } : {}),
  }
  const client = new SyncClient(host, options.access ?? "write")
  const statuses: SyncStatus[] = []
  client.subscribe((s) => statuses.push(s))
  const run = (heartbeat: boolean): void => {
    for (const [id, t] of timers) {
      if ((t.ms === 20_000) !== heartbeat) continue
      timers.delete(id)
      t.f()
      return
    }
  }
  return { client, sockets, epochs, log, statuses, reconnect: () => run(false), beat: () => run(true), delays, clock }
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0))
const empty = (): Uint8Array => new LoroDoc().oplogVersion().encode()

/** An empty server: Welcome with nothing. */
function welcome(s: FakeSocket): void {
  s.open()
  s.frame({ type: "welcome", catchUp: new Uint8Array(), version: empty() })
}

function type(client: SyncClient, text = "a"): void {
  client.doc.getText("t").insert(0, text)
  client.doc.commit()
}

const updates = (s: FakeSocket): number => s.frames().filter((f) => f.type === "update").length

describe("sync client", () => {
  it("sends a large backlog in parts and takes a large catch-up in parts", async () => {
    const { client, sockets } = setup()
    await client.start()
    const server = new LoroDoc()
    server.getText("t").insert(0, "x".repeat(3 * PART))
    server.commit()
    const s = sockets[0]!
    s.open()
    s.frame({ type: "welcome", catchUp: server.export({ mode: "snapshot" }), version: server.oplogVersion().encode() })
    expect(client.doc.getText("t").length).toBe(3 * PART)
    client.doc.getText("t").insert(0, "y".repeat(2 * PART))
    client.doc.commit()
    expect(s.sent.every((m) => m.length <= PART + 9)).toBe(true)
    const update = s.frames().find((f) => f.type === "update")
    expect(update?.type).toBe("update")
    if (update?.type !== "update") return
    server.import(update.update)
    expect(server.getText("t").length).toBe(5 * PART)
  })

  it("is connecting, then live and saved, then saving, then saved again", async () => {
    const { client, sockets, clock } = setup()
    await client.start()
    expect(client.status()).toMatchObject({ link: { kind: "connecting" }, changes: "unknown" })
    welcome(sockets[0]!)
    expect(client.status()).toMatchObject({ link: { kind: "live" }, changes: "saved", pendingSince: undefined })
    clock.now += 5
    type(client)
    expect(client.status()).toMatchObject({ link: { kind: "live" }, changes: "saving", pendingSince: clock.now })
    sockets[0]!.frame({ type: "ack", version: client.doc.oplogVersion().encode() })
    expect(client.status()).toMatchObject({ changes: "saved", pendingSince: undefined })
  })

  it("keeps saying saved when the connection is lost with nothing unsent, and kept when something is", async () => {
    const { client, sockets, reconnect, clock } = setup()
    await client.start()
    welcome(sockets[0]!)
    sockets[0]!.close(Close.lost)
    const lost = client.status()
    expect(lost).toMatchObject({ link: { kind: "reconnecting", cause: "network" }, changes: "saved" })
    expect(lost.link.kind === "reconnecting" && lost.link.retryAt).toBeGreaterThan(clock.now)
    type(client, "offline")
    expect(client.status().changes).toBe("kept")
    reconnect()
    welcome(sockets[1]!)
    // The difference goes out as one update after Welcome.
    expect(updates(sockets[1]!)).toBe(1)
    expect(client.status().changes).toBe("saving")
    sockets[1]!.frame({ type: "ack", version: client.doc.oplogVersion().encode() })
    expect(client.status()).toMatchObject({ link: { kind: "live" }, changes: "saved" })
  })

  it("text that arrives from someone else is not counted as an unsent change", async () => {
    const { client, sockets } = setup()
    await client.start()
    welcome(sockets[0]!)
    type(client, "mine")
    sockets[0]!.frame({ type: "ack", version: client.doc.oplogVersion().encode() })
    expect(client.status().changes).toBe("saved")
    const other = new LoroDoc()
    other.getText("t").insert(0, "theirs ")
    other.commit()
    sockets[0]!.frame({ type: "update", update: other.export({ mode: "update" }) })
    // No Ack follows a passed-on update; the server holds it already.
    expect(client.status().changes).toBe("saved")
    // An own change after it is still seen as unsent until its Ack.
    type(client, "more")
    expect(client.status().changes).toBe("saving")
  })

  it("an edit before the first Welcome is kept on the device and never called saved", async () => {
    const { client, sockets } = setup()
    await client.start()
    type(client)
    expect(client.status().changes).toBe("kept")
    sockets[0]!.close(Close.lost)
    expect(client.status()).toMatchObject({ link: { kind: "reconnecting" }, changes: "kept" })
  })

  it("calls 1012 a restart and 1013, 4002, 4008, 4029 and 4500 busy, and reconnects after each", async () => {
    const { client, sockets, reconnect } = setup()
    await client.start()
    const causes: Record<number, string> = {
      [Close.restarting]: "restarting",
      [Close.tryAgain]: "busy",
      [Close.tooSlow]: "busy",
      [Close.timedOut]: "busy",
      [Close.full]: "busy",
      [Close.serverError]: "busy",
      [Close.lost]: "network",
      [Close.normal]: "network",
    }
    for (const [code, cause] of Object.entries(causes)) {
      const s = sockets.at(-1)!
      welcome(s)
      s.close(Number(code))
      expect(client.status().link, code).toMatchObject({ kind: "reconnecting", cause })
      reconnect()
    }
    expect(sockets.length).toBe(Object.keys(causes).length + 1)
  })

  it("after 4003 it reads on, keeps the refused edit, sends nothing, and sends again when the role returns", async () => {
    const { client, sockets, reconnect, log } = setup()
    await client.start()
    welcome(sockets[0]!)
    type(client, "refused")
    await flush()
    sockets[0]!.close(Close.forbidden, "your role in this project changed; you may no longer edit it")
    expect(client.status()).toMatchObject({ link: { kind: "reconnecting" }, access: "read", demoted: true, changes: "kept" })
    reconnect()
    welcome(sockets[1]!)
    expect(updates(sockets[1]!)).toBe(0)
    expect(client.status()).toMatchObject({ link: { kind: "live" }, access: "read", demoted: true, changes: "kept" })
    // Remote text still arrives.
    const other = new LoroDoc()
    other.getText("t").insert(0, "theirs ")
    other.commit()
    sockets[1]!.frame({ type: "update", update: other.export({ mode: "update" }) })
    expect(client.doc.getText("t").toString()).toContain("theirs")
    expect(client.doc.getText("t").toString()).toContain("refused")
    const fresh = new LoroDoc()
    fresh.importBatch([...log.rows.values()].map((r) => r.bytes))
    expect(fresh.getText("t").toString()).toContain("refused")
    client.setAccess("write")
    expect(updates(sockets[1]!)).toBe(1)
    expect(client.status()).toMatchObject({ access: "write", demoted: false, changes: "saving" })
  })

  it("a reader sends no update and is saved when it holds nothing of its own", async () => {
    const { client, sockets } = setup({ access: "read" })
    await client.start()
    welcome(sockets[0]!)
    expect(client.status()).toMatchObject({ link: { kind: "live" }, access: "read", demoted: false, changes: "saved" })
    expect(updates(sockets[0]!)).toBe(0)
  })

  it("stops at 4401 and at 4004 with the server's reason, and does not reconnect", async () => {
    for (const [code, why, reason] of [
      [Close.signedOut, "signed-out", "your session expired; sign in again"],
      [Close.notFound, "removed", "you are no longer a member of this project"],
    ] as const) {
      const { client, sockets, reconnect } = setup()
      await client.start()
      welcome(sockets[0]!)
      type(client)
      sockets[0]!.close(code, reason)
      expect(client.status()).toMatchObject({ link: { kind: "ended", why, reason }, changes: "kept" })
      reconnect()
      expect(sockets.length).toBe(1)
    }
  })

  it("after three malformed-frame failures, says Sync failed and stops reconnecting", async () => {
    const { client, sockets, reconnect } = setup()
    await client.start()
    for (let i = 0; i < 3; i++) {
      const s = sockets.at(-1)!
      welcome(s)
      s.deliver(new Uint8Array([99]))
      expect(s.readyState).toBe(3)
      if (i < 2) reconnect()
    }
    expect(client.status().link).toMatchObject({ kind: "ended", why: "failed" })
    reconnect()
    expect(sockets.length).toBe(3)
  })

  it("counts a 4000 from the server, and an Ack resets the count", async () => {
    const { client, sockets, reconnect } = setup()
    await client.start()
    for (let i = 0; i < 5; i++) {
      const s = sockets.at(-1)!
      welcome(s)
      if (i % 2 === 1) s.frame({ type: "ack", version: empty() })
      s.close(Close.malformed)
      reconnect()
    }
    expect(client.status().link.kind).not.toBe("ended")
  })

  it("stops at 4130 and keeps the edits on the device", async () => {
    const { client, sockets, log, reconnect } = setup()
    await client.start()
    const s = sockets[0]!
    welcome(s)
    type(client, "kept")
    await flush()
    s.close(Close.tooLarge, "the project is at its size limit")
    expect(client.status()).toMatchObject({ link: { kind: "ended", why: "full" }, changes: "kept" })
    const fresh = new LoroDoc()
    fresh.importBatch([...log.rows.values()].map((r) => r.bytes))
    expect(fresh.getText("t").toString()).toBe("kept")
    reconnect()
    expect(sockets.length).toBe(1)
  })

  it("sends an update again after 4008 and 1013, waiting longer each time until an Ack", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    const { client, sockets, reconnect, delays } = setup()
    await client.start()
    welcome(sockets[0]!)
    type(client, "kept")
    expect(updates(sockets[0]!)).toBe(1)
    sockets[0]!.close(Close.timedOut, "the update did not arrive in time")
    for (const code of [Close.tryAgain, Close.tryAgain]) {
      reconnect()
      const s = sockets.at(-1)!
      welcome(s)
      expect(updates(s)).toBe(1)
      s.close(code, "try again later")
    }
    expect(client.status()).toMatchObject({ link: { kind: "reconnecting", cause: "busy" }, changes: "kept" })
    expect(delays).toEqual([500, 1000, 2000])
    reconnect()
    const s = sockets.at(-1)!
    welcome(s)
    s.frame({ type: "ack", version: client.doc.oplogVersion().encode() })
    expect(client.status().changes).toBe("saved")
    s.close(Close.tooSlow)
    expect(delays.at(-1)).toBe(500)
    vi.restoreAllMocks()
  })

  it("says Nisaba was updated at 4400", async () => {
    const { client, sockets } = setup()
    await client.start()
    sockets[0]!.close(Close.version)
    expect(client.status().link).toMatchObject({ kind: "ended", why: "updated" })
  })

  it("connects at once when asked, without waiting for the backoff", async () => {
    const { client, sockets, reconnect } = setup()
    await client.start()
    welcome(sockets[0]!)
    sockets[0]!.close(Close.lost)
    client.retryNow()
    expect(sockets.length).toBe(2)
    // The timer of the backoff was cleared.
    reconnect()
    expect(sockets.length).toBe(2)
  })

  it("sends a heartbeat every 20 s and gives up on a connection that has been silent for 45 s", async () => {
    const { client, sockets, beat, clock } = setup()
    await client.start()
    const s = sockets[0]!
    welcome(s)
    clock.now += 20_000
    beat()
    expect(s.frames().at(-1)).toEqual({ type: "heartbeat" })
    s.frame({ type: "heartbeat" })
    clock.now += 20_000
    beat()
    expect(client.status().link.kind).toBe("live")
    clock.now += 46_000
    beat()
    expect(client.status().link).toMatchObject({ kind: "reconnecting", cause: "network" })
  })

  it("says not saved on this device when IndexedDB is off or a write fails", async () => {
    const off = setup({ log: null })
    await off.client.start()
    welcome(off.sockets[0]!)
    expect(off.client.status().changes).toBe("saved")
    type(off.client)
    expect(off.client.status().changes).toBe("unsafe")
    expect(off.client.unprotected).toBe(true)
    off.sockets[0]!.frame({ type: "ack", version: off.client.doc.oplogVersion().encode() })
    expect(off.client.status().changes).toBe("saved")
    expect(off.client.unprotected).toBe(false)

    const failing = setup()
    await failing.client.start()
    welcome(failing.sockets[0]!)
    failing.log.broken = true
    type(failing.client)
    await flush()
    expect(failing.client.status().changes).toBe("unsafe")
  })

  it("starts from the device log before the server answers", async () => {
    const first = setup()
    first.log.epoch = "epoch-1"
    await first.client.start()
    type(first.client, "from the device")
    await flush()
    const second = setup({ log: first.log })
    await second.client.start()
    await second.client.loaded
    expect(second.client.doc.getText("t").toString()).toBe("from the device")
    // Hello carries what the device holds, so the server sends only the rest.
    second.sockets[0]!.open()
    const hello = second.sockets[0]!.frames()[0]
    expect(hello?.type === "hello" && hello.version.length).toBeGreaterThan(0)
  })

  it("compacts the device log every 50 entries while the project is open", async () => {
    const { client, sockets, log } = setup()
    await client.start()
    welcome(sockets[0]!)
    for (let i = 0; i < COMPACT_AFTER * 2 + 3; i++) {
      type(client)
      await flush()
    }
    await flush()
    expect(log.compactions).toBe(2)
    expect(log.rows.size).toBeLessThanOrEqual(COMPACT_AFTER)
    const fresh = new LoroDoc()
    fresh.importBatch([...log.rows.values()].map((r) => r.bytes))
    expect(fresh.getText("t").length).toBe(COMPACT_AFTER * 2 + 3)
  })

  it("keeps what another tab wrote to the device log when it compacts", async () => {
    const { client, sockets, log } = setup()
    await client.start()
    welcome(sockets[0]!)
    // Another tab of the same person writes an offline edit into the same log.
    const tab = new LoroDoc()
    tab.getText("t").insert(0, "from the other tab ")
    tab.commit()
    log.foreign.add((await log.append(tab.export({ mode: "update" }))) as number)
    for (let i = 0; i < COMPACT_AFTER; i++) {
      type(client)
      await flush()
    }
    await flush()
    expect(log.compactions).toBe(1)
    const fresh = new LoroDoc()
    fresh.importBatch([...log.rows.values()].map((r) => r.bytes))
    expect(fresh.getText("t").toString()).toContain("from the other tab")
    expect(client.doc.getText("t").toString()).toContain("from the other tab")
  })

  it("passes presence on, both ways, only while connected", async () => {
    const { client, sockets } = setup()
    await client.start()
    const seen: Uint8Array[] = []
    client.onPresence((bytes) => seen.push(bytes))
    client.sendPresence(new Uint8Array([1]))
    sockets[0]!.open()
    expect(sockets[0]!.frames().some((f) => f.type === "presence")).toBe(false)
    welcome(sockets[0]!)
    client.sendPresence(new Uint8Array([1, 2]))
    expect(sockets[0]!.frames().at(-1)).toEqual({ type: "presence", state: new Uint8Array([1, 2]) })
    sockets[0]!.frame({ type: "presence", state: new Uint8Array([7]) })
    expect(seen).toEqual([new Uint8Array([7])])
  })

  it("closes its socket and stays quiet after stop", async () => {
    const { client, sockets, reconnect, statuses } = setup()
    await client.start()
    welcome(sockets[0]!)
    const before = statuses.length
    client.stop()
    expect(sockets[0]!.readyState).toBe(3)
    reconnect()
    expect(sockets.length).toBe(1)
    expect(statuses.length).toBe(before)
  })

  it("flushes foreign edits imported during compaction so subsequent local edits do not stall", async () => {
    const { client, sockets, log } = setup()
    await client.start()
    const server = new LoroDoc()
    const s = sockets[0]!
    welcome(s)

    // Another offline tab writes FOREIGN into the same device log.
    const otherTab = new LoroDoc()
    otherTab.getText("t").insert(0, "FOREIGN ")
    otherTab.commit()
    log.foreign.add((await log.append(otherTab.export({ mode: "update" }))) as number)

    // 50 acked local commits trigger compaction.
    let forwarded = 0
    const applyClientUpdates = (): void => {
      const frames = s.frames()
      for (; forwarded < frames.length; forwarded++) {
        const f = frames[forwarded]!
        if (f.type === "update") server.import(f.update)
      }
    }
    for (let i = 0; i < COMPACT_AFTER; i++) {
      type(client, ".")
      applyClientUpdates()
      s.frame({ type: "ack", version: server.oplogVersion().encode() })
      await flush()
    }
    await flush()
    expect(log.compactions).toBe(1)

    // Compaction immediately flushed FOREIGN; subsequent local edit NEW depends on it and applies cleanly.
    applyClientUpdates()
    expect(server.getText("t").toString()).toContain("FOREIGN ")
    s.frame({ type: "ack", version: server.oplogVersion().encode() })

    client.doc.getText("t").insert(client.doc.getText("t").length, "NEW")
    client.doc.commit()
    applyClientUpdates()
    expect(server.getText("t").toString()).toContain("FOREIGN ")
    expect(server.getText("t").toString()).toContain("NEW")
  })

  it("refuses to reconnect and flush offline drafts when another account is signed in", async () => {
    let accountState: "match" | "mismatch" | "unreachable" = "match"
    const { client, sockets, reconnect } = setup({
      verifyAccount: () => Promise.resolve(accountState),
    })
    await client.start()
    await flush()
    expect(sockets.length).toBe(1)
    welcome(sockets[0]!)
    sockets[0]!.close(Close.lost)

    // Offline edit by account A.
    type(client, "account-a-secret")
    expect(client.status().changes).toBe("kept")

    // While server is unreachable, reconnect retries without opening a socket.
    accountState = "unreachable"
    reconnect()
    await flush()
    expect(sockets.length).toBe(1)
    expect(client.status().link).toMatchObject({ kind: "reconnecting", cause: "network" })

    // Another tab switched to account B: client stops with signed-out and never opens a socket.
    accountState = "mismatch"
    reconnect()
    await flush()
    expect(sockets.length).toBe(1)
    expect(client.status()).toMatchObject({
      link: { kind: "ended", why: "signed-out" },
      changes: "kept",
    })
  })

  it("backs off when account verification hangs and treats HTTP 401 as mismatch", async () => {
    vi.useFakeTimers()
    try {
      vi.stubGlobal("fetch", () => new Promise(() => {}))
      let sockets = 0
      const host: ClientHost = {
        ...browserHost("alice", "p"),
        openLog: () => Promise.reject(new Error("off")),
        socket: () => {
          sockets++
          throw new Error("unexpected socket")
        },
      }
      const client = new SyncClient(host)
      await client.start()
      expect(client.status().link).toEqual({ kind: "connecting" })
      await vi.advanceTimersByTimeAsync(VERIFY_TIMEOUT_MS)
      expect(sockets).toBe(0)
      expect(client.status().link).toMatchObject({ kind: "reconnecting", cause: "network" })
      client.stop()

      vi.stubGlobal("fetch", () => Promise.resolve(new Response("", { status: 401 })))
      expect(await browserHost("alice", "p").verifyAccount!()).toBe("mismatch")
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it("stops reconnecting on 4409 (project replaced) and sends stored epoch on connect", async () => {
    const log = new FakeLog()
    log.epoch = "epoch-old-123"
    const { client, sockets, epochs, delays } = setup({ log })
    await client.start()
    expect(epochs).toEqual(["epoch-old-123"])
    sockets[0]!.open()
    sockets[0]!.close(Close.replaced, "this project was replaced by an archive import")
    expect(client.status().link).toEqual({
      kind: "ended",
      why: "replaced",
      reason: "this project was replaced by an archive import",
    })
    expect(delays).toEqual([])
    expect(sockets.length).toBe(1)
  })

  it("fresh client sends expectedEpoch and persists it only on Welcome, not on 4409", async () => {
    // 1. Rejected with 4409 before Welcome -> epoch is NOT persisted.
    const rejectedLog = new FakeLog()
    const rejected = setup({ log: rejectedLog })
    expect(await rejected.client.prepare()).toBeUndefined()
    await rejected.client.start("epoch-e1")
    expect(rejected.epochs).toEqual(["epoch-e1"])
    expect(rejectedLog.epoch).toBeUndefined()
    rejected.sockets[0]!.open()
    rejected.sockets[0]!.close(Close.replaced, "replaced")
    await flush()
    expect(rejectedLog.epoch).toBeUndefined()
    expect(rejected.client.status().link).toMatchObject({ kind: "ended", why: "replaced" })

    // 2. Accepted with Welcome -> epoch IS persisted and noteOpened never overwrites it.
    const acceptedLog = new FakeLog()
    const accepted = setup({ log: acceptedLog })
    expect(await accepted.client.prepare()).toBeUndefined()
    await accepted.client.start("epoch-e2")
    expect(accepted.epochs).toEqual(["epoch-e2"])
    expect(acceptedLog.epoch).toBeUndefined()
    welcome(accepted.sockets[0]!)
    await flush()
    expect(acceptedLog.epoch).toBe("epoch-e2")

    // Metadata updates via noteOpened never alter the stored epoch.
    await acceptedLog.noteOpened("Renamed Project", "owner")
    expect(acceptedLog.epoch).toBe("epoch-e2")

    // Returning client with stored epoch ignores a newer expectedEpoch passed to start().
    const returning = setup({ log: acceptedLog })
    expect(await returning.client.prepare()).toBe("epoch-e2")
    await returning.client.start("epoch-e3")
    expect(returning.epochs).toEqual(["epoch-e2"])
    expect(acceptedLog.epoch).toBe("epoch-e2")
  })

  it("requires explicit recovery for a nonempty legacy cache without a stored epoch", async () => {
    const legacyLog = new FakeLog()
    const oldDoc = new LoroDoc()
    oldDoc.getText("t").insert(0, "legacy offline draft")
    oldDoc.commit()
    await legacyLog.append(oldDoc.export({ mode: "update" }))
    expect(legacyLog.epoch).toBeUndefined()

    const { client, sockets } = setup({ log: legacyLog })
    expect(await client.prepare()).toBeUndefined()
    await client.start("epoch-new-after-replace")
    await client.loaded

    // Local text stays readable for download, but no socket opens and the new epoch is never adopted.
    expect(client.doc.getText("t").toString()).toBe("legacy offline draft")
    expect(sockets.length).toBe(0)
    expect(legacyLog.epoch).toBeUndefined()
    expect(client.status()).toMatchObject({
      link: { kind: "ended", why: "replaced" },
      changes: "kept",
    })
  })

  it("prevents a stale tab from appending or compacting old-epoch updates after another tab reloads", async () => {
    const sharedLog = new FakeLog()
    sharedLog.epoch = "epoch-e1"

    // Tab B is open on epoch-e1 and goes offline.
    const tabB = setup({ log: sharedLog })
    await tabB.client.start()
    welcome(tabB.sockets[0]!)
    tabB.sockets[0]!.close(Close.lost)

    // Tab A clears the shared log and reloads with the replacement epoch-e2.
    await sharedLog.forget()
    const tabA = setup({ log: sharedLog })
    await tabA.client.start("epoch-e2")
    const replacedDoc = new LoroDoc()
    replacedDoc.getText("t").insert(0, "replaced document")
    replacedDoc.commit()
    tabA.sockets[0]!.open()
    tabA.sockets[0]!.frame({
      type: "welcome",
      catchUp: replacedDoc.export({ mode: "snapshot" }),
      version: replacedDoc.oplogVersion().encode(),
    })
    await flush()
    expect(sharedLog.epoch).toBe("epoch-e2")
    const rowsAfterTabA = sharedLog.rows.size

    // Tab B wakes up on epoch-e1 and attempts to edit: append rejects and Tab B enters replaced state
    // with unsafe/unprotected status so closing or reloading warns about the in-memory edit.
    type(tabB.client, "stale edit from tab B")
    await flush()
    expect(tabB.client.status()).toMatchObject({
      link: { kind: "ended", why: "replaced" },
      changes: "unsafe",
    })
    expect(tabB.client.unprotected).toBe(true)
    expect(sharedLog.rows.size).toBe(rowsAfterTabA)
    expect(sharedLog.epoch).toBe("epoch-e2")

    // Reopening the shared log yields only the replacement document, with zero stale edits from Tab B.
    const check = new LoroDoc()
    check.importBatch([...sharedLog.rows.values()].map((r) => r.bytes))
    expect(check.getText("t").toString()).toBe("replaced document")

    // Also verify a deferred idle compaction from a stale tab cannot overwrite the new epoch's log.
    const sharedLog2 = new FakeLog()
    sharedLog2.epoch = "epoch-e1"
    const idleCallbacks: (() => void)[] = []
    const hostStale: ClientHost = {
      openLog: () => Promise.resolve(sharedLog2 as unknown as DeviceLog),
      socket: () => new FakeSocket() as unknown as WebSocket,
      setTimeout: () => 1,
      clearTimeout: () => {},
      now: () => 1_000_000,
      idle: (f) => idleCallbacks.push(f),
    }
    const staleTab = new SyncClient(hostStale, "write")
    await staleTab.start()
    for (let i = 0; i < COMPACT_AFTER; i++) {
      type(staleTab, "x")
      await flush()
    }
    expect(idleCallbacks.length).toBe(1)

    // Another tab forgets and binds epoch-e2 BEFORE staleTab's idle compaction runs.
    await sharedLog2.forget()
    await sharedLog2.setEpoch("epoch-e2")
    await sharedLog2.append(replacedDoc.export({ mode: "snapshot" }), "epoch-e2")
    const compactionsBefore = sharedLog2.compactions

    // Now staleTab's queued idle compaction runs: it must abort without touching epoch-e2's log.
    idleCallbacks[0]!()
    await flush()
    expect(sharedLog2.compactions).toBe(compactionsBefore)
    expect(sharedLog2.epoch).toBe("epoch-e2")
    expect(staleTab.status().link).toMatchObject({ kind: "ended", why: "replaced" })
    const check2 = new LoroDoc()
    check2.importBatch([...sharedLog2.rows.values()].map((r) => r.bytes))
    expect(check2.getText("t").toString()).toBe("replaced document")
  })

  it("encodes nothing unexpected for a heartbeat", () => {
    expect(encode({ type: "heartbeat" })).toEqual(new Uint8Array([6]))
  })
})
