/**
 * The device copy of a project: every Loro update in IndexedDB, written as it
 * happens, so an edit survives a reload, a closed tab or a crash before the
 * server has it.
 *
 * A copy belongs to one account and one project. Two people who use the same
 * browser never see each other's unsent text, and a person who signs in
 * again finds theirs.
 *
 * The database also keeps a short list of the projects this account has
 * opened here, so the project list can name them when the server cannot be
 * reached.
 */

import type { Role } from "../app/api.gen"

/** A project this device holds a copy of. */
export interface Held {
  owner: string
  user: string
  project: string
  name: string
  /** The person's role when they last opened it with the server reachable. */
  role: Role
  openedAt: number
  /** The project epoch this device log belongs to. */
  epoch?: string
}

const DB = "nisaba"
/** Version 2 keys the log by account and project. Nothing older is kept. */
const VERSION = 2

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      for (const name of Array.from(db.objectStoreNames)) db.deleteObjectStore(name)
      db.createObjectStore("log", { autoIncrement: true }).createIndex("owner", "owner")
      db.createObjectStore("held", { keyPath: "owner" }).createIndex("user", "user")
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
    req.onblocked = () => reject(new Error("another tab holds an older copy of the database open"))
  })
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = tx.onabort = () => reject(tx.error)
  })
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

const ownerOf = (user: string, project: string): string => `${user}/${project}`

export class DeviceLog {
  /** Marks the entries this page wrote, so it can tell them from another tab's. */
  private readonly tab = crypto.randomUUID()

  private constructor(
    private readonly db: IDBDatabase,
    private readonly user: string,
    private readonly project: string,
  ) {}

  static async open(user: string, project: string): Promise<DeviceLog> {
    return new DeviceLog(await openDb(), user, project)
  }

  /** The projects this account has opened on this device, newest first. */
  static async held(user: string): Promise<Held[]> {
    const db = await openDb()
    try {
      const rows = await request(db.transaction("held").objectStore("held").index("user").getAll(user) as IDBRequest<Held[]>)
      return rows.sort((a, b) => b.openedAt - a.openedAt)
    } finally {
      db.close()
    }
  }

  private get owner(): string {
    return ownerOf(this.user, this.project)
  }

  /** Every entry of this project, oldest first, with its key and whether this page wrote it. */
  async load(): Promise<{ keys: IDBValidKey[]; blobs: Uint8Array[]; own: boolean[] }> {
    const index = this.db.transaction("log").objectStore("log").index("owner")
    const [keys, rows] = await Promise.all([
      request(index.getAllKeys(this.owner)),
      request(index.getAll(this.owner) as IDBRequest<{ bytes: Uint8Array; tab?: string }[]>),
    ])
    return { keys, blobs: rows.map((row) => row.bytes), own: rows.map((row) => row.tab === this.tab) }
  }

  /** Adds one update and resolves with its key once it is on disk. */
  async append(bytes: Uint8Array): Promise<IDBValidKey> {
    const tx = this.db.transaction("log", "readwrite")
    const added = request(tx.objectStore("log").add({ owner: this.owner, bytes: bytes.slice(), tab: this.tab }))
    await done(tx)
    return added
  }

  /** Replaces the rows in `keys` with one snapshot, in one transaction. */
  async compact(keys: IDBValidKey[], snapshot: Uint8Array): Promise<IDBValidKey> {
    const tx = this.db.transaction("log", "readwrite")
    const store = tx.objectStore("log")
    for (const key of keys) store.delete(key)
    const added = request(store.add({ owner: this.owner, bytes: snapshot, tab: this.tab }))
    await done(tx)
    return added
  }

  /** Returns the project epoch recorded for this device log, if any. */
  async getEpoch(): Promise<string | undefined> {
    const row = (await request(this.db.transaction("held").objectStore("held").get(this.owner) as IDBRequest<Held | undefined>)) ?? undefined
    return row?.epoch
  }

  /**
   * Binds this device log to `epoch` once the sync server has accepted that
   * epoch in `Welcome`. Never overwrites an already-recorded epoch; clearing
   * the device log via `forget()` is required before binding to a new epoch.
   */
  async setEpoch(epoch: string): Promise<void> {
    if (!epoch) return
    const tx = this.db.transaction("held", "readwrite")
    const store = tx.objectStore("held")
    const existing = (await request(store.get(this.owner) as IDBRequest<Held | undefined>)) ?? undefined
    if (existing?.epoch) return done(tx)
    const row: Held = {
      owner: this.owner,
      user: this.user,
      project: this.project,
      name: existing?.name ?? "",
      role: existing?.role ?? "viewer",
      openedAt: existing?.openedAt ?? Date.now(),
      epoch,
    }
    store.put(row)
    return done(tx)
  }

  /**
   * Records that this account opened the project here, under its current name
   * and role. Never sets or modifies the device log's `epoch`, which is owned
   * strictly by the sync handshake (`setEpoch`).
   */
  async noteOpened(name: string, role: Role, now = Date.now()): Promise<void> {
    const tx = this.db.transaction("held", "readwrite")
    const store = tx.objectStore("held")
    const existing = (await request(store.get(this.owner) as IDBRequest<Held | undefined>)) ?? undefined
    const row: Held = {
      owner: this.owner,
      user: this.user,
      project: this.project,
      name,
      role,
      openedAt: now,
      ...(existing?.epoch ? { epoch: existing.epoch } : {}),
    }
    store.put(row)
    return done(tx)
  }

  /** Removes this project's copy from the device. */
  async forget(): Promise<void> {
    const { keys } = await this.load()
    const tx = this.db.transaction(["log", "held"], "readwrite")
    for (const key of keys) tx.objectStore("log").delete(key)
    tx.objectStore("held").delete(this.owner)
    return done(tx)
  }

  close(): void {
    this.db.close()
  }
}
