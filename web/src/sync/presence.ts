/**
 * Who else has the project open, and where their cursors are.
 *
 * Each client keeps one entry in a Loro ephemeral store under its peer id:
 * the person's name, the file they are in and their selection as Loro
 * cursors, which stay on their characters while others type. The entries
 * travel in Presence frames. The server passes them on and stores nothing.
 * An entry that is not refreshed for 30 s is dropped.
 */
import { Cursor, EphemeralStore, type LoroDoc, type LoroText } from "loro-crdt"
import type { SyncClient } from "../sync/client"

interface Entry {
  user: string
  name: string
  file: string
  anchor: Uint8Array | null
  head: Uint8Array | null
  at: number
  [key: string]: string | number | Uint8Array | null
}

export interface Person {
  peer: string
  user: string
  name: string
  /** The id of the file they have open. */
  file: string
  /** 0 to 5; picks one of six colours. */
  color: number
}

export interface RemoteCursor {
  name: string
  color: number
  anchor: number
  head: number
}

const TIMEOUT_MS = 30_000
const REFRESH_MS = 10_000
const COLORS = 6

/** One of six colours, the same for a person everywhere. */
export function colorOf(user: string): number {
  let hash = 0
  for (let i = 0; i < user.length; i++) hash = (hash * 31 + user.charCodeAt(i)) >>> 0
  return hash % COLORS
}

export class Presence {
  private readonly store = new EphemeralStore<Record<string, Entry>>(TIMEOUT_MS)
  private readonly key: string
  private mine: Entry
  private readonly timer: ReturnType<typeof setInterval>
  private readonly cleanups: (() => void)[] = []
  private readonly listeners = new Set<() => void>()
  private pending: ReturnType<typeof setTimeout> | undefined
  private destroyed = false

  constructor(
    private readonly doc: LoroDoc,
    sync: SyncClient,
    me: { id: string; name: string },
  ) {
    let live = false
    this.key = doc.peerIdStr
    this.mine = { user: me.id, name: me.name, file: "", anchor: null, head: null, at: Date.now() }
    this.cleanups.push(
      this.store.subscribeLocalUpdates((bytes) => sync.sendPresence(bytes)),
      sync.onPresence((bytes) => {
        const known = this.store.keys().length
        try {
          this.store.apply(bytes)
        } catch {
          return
        }
        // Someone new: tell them where this client is without waiting for the next refresh.
        if (this.store.keys().length > known) this.publish()
      }),
      this.store.subscribe(() => this.listeners.forEach((l) => l())),
      // A new connection has not heard of this client yet.
      sync.subscribe((status) => {
        const now = status.link.kind === "live"
        if (now && !live) this.publish()
        live = now
      }),
    )
    this.timer = setInterval(() => this.publish(), REFRESH_MS)
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    clearTimeout(this.pending)
    clearInterval(this.timer)
    this.store.delete(this.key)
    for (const cleanup of this.cleanups) cleanup()
    this.store.destroy()
    this.listeners.clear()
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private publish(): void {
    this.mine = { ...this.mine, at: Date.now() }
    this.store.set(this.key, this.mine)
  }

  /** Records this client's file and selection. */
  setLocal(file: string, text: LoroText | undefined, anchor: number, head: number): void {
    this.mine = {
      ...this.mine,
      file,
      anchor: text?.getCursor(anchor)?.encode() ?? null,
      head: text?.getCursor(head)?.encode() ?? null,
    }
    this.pending ??= setTimeout(() => {
      this.pending = undefined
      this.publish()
    }, 50)
  }

  private others(): [string, Entry][] {
    const byUser = new Map<string, [string, Entry]>()
    for (const [peer, e] of Object.entries(this.store.getAllStates())) {
      if (peer === this.key || !e || e.user === this.mine.user) continue
      const prev = byUser.get(e.user)
      if (!prev || (e.at ?? 0) > (prev[1].at ?? 0) || ((e.at ?? 0) === (prev[1].at ?? 0) && !prev[1].file && Boolean(e.file))) {
        byUser.set(e.user, [peer, e])
      }
    }
    return [...byUser.values()]
  }

  /** The other people currently present, deduplicated by user and sorted by name. */
  people(): Person[] {
    return this.others()
      .map(([peer, e]) => ({ peer, user: e.user, name: e.name, file: e.file, color: colorOf(e.user) }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.peer.localeCompare(b.peer))
  }

  /** Where `peer` is in the source now: their open file and caret offset, when known. */
  place(peer: string, length: (file: string) => number | undefined): { file: string; offset?: number } | undefined {
    const entry = this.others().find(([p]) => p === peer)?.[1]
    if (!entry?.file) return undefined
    const len = length(entry.file)
    if (len === undefined) return undefined
    const raw = entry.head ?? entry.anchor
    if (!raw) return { file: entry.file }
    try {
      const offset = this.doc.getCursorPos(Cursor.decode(raw))?.offset
      return offset === undefined ? { file: entry.file } : { file: entry.file, offset: Math.min(offset, len) }
    } catch {
      return { file: entry.file }
    }
  }

  /** The cursors of other clients in file `file`, as positions in its text now. */
  cursors(file: string, length: number): RemoteCursor[] {
    const out: RemoteCursor[] = []
    for (const [, e] of this.others()) {
      if (e.file !== file || !e.anchor) continue
      try {
        const at = (bytes: Uint8Array): number => Math.min(this.doc.getCursorPos(Cursor.decode(bytes))?.offset ?? 0, length)
        const anchor = at(e.anchor)
        out.push({ name: e.name, color: colorOf(e.user), anchor, head: e.head ? at(e.head) : anchor })
      } catch {
        // A cursor into text this client does not have yet.
      }
    }
    return out
  }
}
