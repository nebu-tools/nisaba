import { LoroDoc } from "loro-crdt/nodejs"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { SyncClient } from "./client"
import { Presence } from "./presence"

vi.mock("../loro", () => import("loro-crdt/nodejs"))

function pair() {
  const listeners = new Map<string, Set<(bytes: Uint8Array) => void>>()
  const make = (id: string) => {
    const incoming = new Set<(bytes: Uint8Array) => void>()
    listeners.set(id, incoming)
    const sync = {
      sendPresence(bytes: Uint8Array) {
        for (const [other, set] of listeners) if (other !== id) for (const fn of set) fn(bytes)
      },
      onPresence(fn: (bytes: Uint8Array) => void) {
        incoming.add(fn)
        return () => incoming.delete(fn)
      },
      subscribe: () => () => {},
    } as unknown as SyncClient
    return sync
  }
  return { a: make("a"), b: make("b") }
}

describe("presence", () => {
  afterEach(() => vi.useRealTimers())

  it("tracks a collaborator's file and live cursor offset across edits", () => {
    vi.useFakeTimers()
    const docA = new LoroDoc()
    const docB = new LoroDoc()
    docA.getText("main").insert(0, "Hello world\nSecond line")
    docA.commit()
    docB.import(docA.export({ mode: "snapshot" }))

    const wire = pair()
    const a = new Presence(docA, wire.a, { id: "u1", name: "Ada" })
    const b = new Presence(docB, wire.b, { id: "u2", name: "Ben" })
    try {
      const textB = docB.getText("main")
      b.setLocal("f1", textB, 12, 18)
      vi.advanceTimersByTime(60)

      const [ben] = a.people()
      expect(ben).toMatchObject({ user: "u2", name: "Ben", file: "f1" })

      // Head offset is used as the caret target.
      expect(a.place(ben!.peer, (id) => (id === "f1" ? docA.getText("main").length : undefined))).toEqual({
        file: "f1",
        offset: 18,
      })

      // Local edits ahead of Ben's cursor shift the resolved offset automatically.
      docA.getText("main").insert(0, "Prefix: ")
      docA.commit()
      expect(a.place(ben!.peer, (id) => (id === "f1" ? docA.getText("main").length : undefined))).toEqual({
        file: "f1",
        offset: 26,
      })

      // Missing/deleted file or peer without a file returns undefined.
      expect(a.place(ben!.peer, () => undefined)).toBeUndefined()
      expect(a.place("unknown-peer", () => 100)).toBeUndefined()

      // A peer with an open file but no cursor still resolves to their file.
      b.setLocal("f1", undefined, 0, 0)
      vi.advanceTimersByTime(60)
      expect(a.place(ben!.peer, (id) => (id === "f1" ? docA.getText("main").length : undefined))).toEqual({ file: "f1" })

      // Clearing the file returns undefined.
      b.setLocal("", undefined, 0, 0)
      vi.advanceTimersByTime(60)
      expect(a.place(ben!.peer, () => 100)).toBeUndefined()
    } finally {
      a.destroy()
      b.destroy()
    }
  })
})
