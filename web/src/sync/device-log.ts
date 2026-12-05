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

/** Thrown when a device-log write or load targets a stale project epoch. */
export class EpochMismatchError extends Error {
  constructor() {
    super("device log epoch mismatch")
    this.name = "EpochMismatchError"
  }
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

  /**
   * Every entry of this project, oldest first, with its key, whether this page
   * wrote it, and the stored project epoch — all read in one transaction.
   * When `expectedEpoch` is provided, rejects with [`EpochMismatchError`] if
   * the stored epoch does not match and filters entries to `expectedEpoch`.
   */
  async load(expectedEpoch?: string): Promise<{ keys: IDBValidKey[]; blobs: Uint8Array[]; own: boolean[]; epoch: string | undefined }> {
    const tx = this.db.transaction(["log", "held"], "readonly")
    const heldStore = tx.objectStore("held")
    const index = tx.objectStore("log").index("owner")
    const [held, allKeys, allRows] = await Promise.all([
      request(heldStore.get(this.owner) as IDBRequest<Held | undefined>),
      request(index.getAllKeys(this.owner)),
      request(index.getAll(this.owner) as IDBRequest<{ bytes: Uint8Array; tab?: string; epoch?: string }[]>),
    ])
    const epoch = held?.epoch
    if (expectedEpoch !== undefined && epoch !== expectedEpoch) {
      throw new EpochMismatchError()
    }
    const keys: IDBValidKey[] = []
    const blobs: Uint8Array[] = []
    const own: boolean[] = []
    for (let i = 0; i < allRows.length; i++) {
      const row = allRows[i]!
      if (expectedEpoch !== undefined && row.epoch !== undefined && row.epoch !== expectedEpoch) continue
      keys.push(allKeys[i]!)
      blobs.push(row.bytes)
      own.push(row.tab === this.tab)
    }
    return { keys, blobs, own, epoch }
  }

  /**
   * Adds one update and resolves with its key once it is on disk.
   * When `expectedEpoch` is provided, checks `held.epoch === expectedEpoch`
   * inside the same transaction and rejects with [`EpochMismatchError`] if the
   * log was cleared or switched to another epoch by another tab.
   */
  async append(bytes: Uint8Array, expectedEpoch?: string): Promise<IDBValidKey> {
    const tx = this.db.transaction(["log", "held"], "readwrite")
    if (expectedEpoch !== undefined) {
      const held = (await request(tx.objectStore("held").get(this.owner) as IDBRequest<Held | undefined>)) ?? undefined
      if (held?.epoch !== expectedEpoch) throw new EpochMismatchError()
    }
    const added = request(
      tx.objectStore("log").add({
        owner: this.owner,
        bytes: bytes.slice(),
        tab: this.tab,
        ...(expectedEpoch !== undefined ? { epoch: expectedEpoch } : {}),
      }),
    )
    await done(tx)
    return added
  }

  /**
   * Replaces the rows in `keys` with one snapshot, in one transaction.
   * When `expectedEpoch` is provided, checks `held.epoch === expectedEpoch`
   * atomically before mutating `log`.
   */
  async compact(keys: IDBValidKey[], snapshot: Uint8Array, expectedEpoch?: string): Promise<IDBValidKey> {
    const tx = this.db.transaction(["log", "held"], "readwrite")
    if (expectedEpoch !== undefined) {
      const held = (await request(tx.objectStore("held").get(this.owner) as IDBRequest<Held | undefined>)) ?? undefined
      if (held?.epoch !== expectedEpoch) throw new EpochMismatchError()
    }
    const store = tx.objectStore("log")
    for (const key of keys) store.delete(key)
    const added = request(
      store.add({
        owner: this.owner,
        bytes: snapshot,
        tab: this.tab,
        ...(expectedEpoch !== undefined ? { epoch: expectedEpoch } : {}),
      }),
    )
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
   * epoch in `Welcome`. Rejects with [`EpochMismatchError`] if another tab has
   * already bound this project to a different epoch or if unbound legacy rows
   * already exist in `log`.
   */
  async setEpoch(epoch: string): Promise<void> {
    if (!epoch) return
    const tx = this.db.transaction(["log", "held"], "readwrite")
    const heldStore = tx.objectStore("held")
    const logIndex = tx.objectStore("log").index("owner")
    const [existing, existingCount] = await Promise.all([
      request(heldStore.get(this.owner) as IDBRequest<Held | undefined>),
      request(logIndex.count(this.owner)),
    ])
    if (existing?.epoch) {
      if (existing.epoch !== epoch) throw new EpochMismatchError()
      return done(tx)
    }
    if (existingCount > 0) throw new EpochMismatchError()
    const row: Held = {
      owner: this.owner,
      user: this.user,
      project: this.project,
      name: existing?.name ?? "",
      role: existing?.role ?? "viewer",
      openedAt: existing?.openedAt ?? Date.now(),
      epoch,
    }
    heldStore.put(row)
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

  /** Removes this project's copy from the device in one atomic transaction. */
  async forget(): Promise<void> {
    const tx = this.db.transaction(["log", "held"], "readwrite")
    const logStore = tx.objectStore("log")
    const keys = await request(logStore.index("owner").getAllKeys(this.owner))
    for (const key of keys) logStore.delete(key)
    tx.objectStore("held").delete(this.owner)
    return done(tx)
  }

  close(): void {
    this.db.close()
  }
}
