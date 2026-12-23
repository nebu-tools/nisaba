import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { LoroDoc, type LoroMap, type LoroText } from "loro-crdt/nodejs"
import { describe, expect, it, vi } from "vitest"
import { createTextFile, projectFiles } from "./files"

vi.mock("../loro", () => import("loro-crdt/nodejs"))
import {
  DELETED,
  INSERTED,
  acceptAllSuggestions,
  acceptSuggestion,
  configureTextStyles,
  createThread,
  editMessage,
  encodeMark,
  listSuggestions,
  listThreads,
  projectTextInView,
  rejectAllSuggestions,
  rejectSuggestion,
  replyThread,
  setThreadResolved,
  textInView,
  toOriginalRange,
  toProjectedOffset,
} from "./review"

interface ViewFixture {
  cases: {
    name: string
    segments: { text: string; mark?: "ins" | "del" }[]
    written: string
    applied: string
    original: string
  }[]
}

describe("review view projection", () => {
  it("matches crates/nisaba-server/tests/fixtures/views.json byte-for-byte", () => {
    const raw = readFileSync(resolve(__dirname, "../../../crates/nisaba-server/tests/fixtures/views.json"), "utf8")
    const fixture = JSON.parse(raw) as ViewFixture
    expect(fixture.cases.length).toBeGreaterThan(0)

    for (const c of fixture.cases) {
      const doc = new LoroDoc()
      configureTextStyles(doc)
      const text = doc.getText("t")
      const marks: { start: number; end: number; mark: "ins" | "del" }[] = []
      for (const seg of c.segments) {
        const start = text.length
        text.insert(start, seg.text)
        if (seg.mark) marks.push({ start, end: text.length, mark: seg.mark })
      }
      const val = encodeMark({ id: "s1", author: "u", time: 0 })
      for (const m of marks) {
        text.mark({ start: m.start, end: m.end }, m.mark, val)
      }
      doc.commit()

      expect(textInView(text, "written"), `${c.name}: written`).toBe(c.written)
      expect(textInView(text, "applied"), `${c.name}: applied`).toBe(c.applied)
      expect(textInView(text, "original"), `${c.name}: original`).toBe(c.original)
    }
  })

  it("maps projected UTF-16 diagnostic offsets back to original editor offsets including non-ASCII", () => {
    const doc = new LoroDoc()
    configureTextStyles(doc)
    const text = doc.getText("t")
    text.insert(0, "The 🦀crabwhelk hunts.")
    const val = encodeMark({ id: "s1", author: "u", time: 1 })
    // "The " = 4, "🦀crab" = 6 UTF-16 units (4..10), "whelk" = 5 (10..15)
    text.mark({ start: 4, end: 10 }, DELETED, val)
    text.mark({ start: 10, end: 15 }, INSERTED, val)
    doc.commit()

    const applied = projectTextInView(text, "applied")
    expect(applied.text).toBe("The whelk hunts.")
    expect(toOriginalRange(applied, 0, 4)).toEqual({ start: 0, end: 4 })
    expect(toOriginalRange(applied, 4, 9)).toEqual({ start: 10, end: 15 })
    expect(toOriginalRange(applied, 10, 15)).toEqual({ start: 16, end: 21 })

    const original = projectTextInView(text, "original")
    expect(original.text).toBe("The 🦀crab hunts.")
    expect(toOriginalRange(original, 4, 10)).toEqual({ start: 4, end: 10 })
    expect(toOriginalRange(original, 11, 16)).toEqual({ start: 16, end: 21 })

    // Round-trip `toProjectedOffset` <-> `toOriginalRange` across all three views.
    const written = projectTextInView(text, "written")
    for (const offset of [0, 4, 6, 10, 15, 16, 21]) {
      expect(toProjectedOffset(written, offset)).toBe(offset)
      expect(toOriginalRange(written, offset, offset).start).toBe(offset)
    }

    // In `applied`, offsets in kept regions round-trip; offsets in dropped `del` (4..10) clamp to 4.
    expect(toProjectedOffset(applied, 0)).toBe(0)
    expect(toProjectedOffset(applied, 4)).toBe(4)
    expect(toProjectedOffset(applied, 7)).toBe(4)
    expect(toProjectedOffset(applied, 10)).toBe(4)
    expect(toProjectedOffset(applied, 12)).toBe(6)
    expect(toProjectedOffset(applied, 16)).toBe(10)
    expect(toOriginalRange(applied, toProjectedOffset(applied, 12), toProjectedOffset(applied, 12)).start).toBe(12)
    expect(toOriginalRange(applied, toProjectedOffset(applied, 16), toProjectedOffset(applied, 16)).start).toBe(16)

    // In `original`, offsets in kept regions round-trip; offsets in dropped `ins` (10..15) clamp to 10.
    expect(toProjectedOffset(original, 0)).toBe(0)
    expect(toProjectedOffset(original, 6)).toBe(6)
    expect(toProjectedOffset(original, 12)).toBe(10)
    expect(toProjectedOffset(original, 16)).toBe(11)
    expect(toOriginalRange(original, toProjectedOffset(original, 6), toProjectedOffset(original, 6)).start).toBe(6)
    expect(toOriginalRange(original, toProjectedOffset(original, 16), toProjectedOffset(original, 16)).start).toBe(16)
  })
})

describe("tracked change suggestions", () => {
  it("lists, accepts, and rejects insertions and deletions", () => {
    const doc = new LoroDoc()
    configureTextStyles(doc)
    const fileId = createTextFile(doc, "main.typ", "The crabwhelk hunts.")
    const text = (doc.getMap("files").get(fileId) as LoroMap).get("text") as LoroText
    text.mark({ start: 4, end: 8 }, DELETED, encodeMark({ id: "d1", author: "u1", time: 10 }))
    text.mark({ start: 8, end: 13 }, INSERTED, encodeMark({ id: "i1", author: "u2", time: 20 }))
    doc.commit()

    const spans = listSuggestions(text, fileId, "main.typ")
    expect(spans).toHaveLength(2)
    expect(spans[0]).toMatchObject({ kind: "del", id: "d1", author: "u1", from: 4, to: 8, text: "crab" })
    expect(spans[1]).toMatchObject({ kind: "ins", id: "i1", author: "u2", from: 8, to: 13, text: "whelk" })

    // Accept insertion -> unmarks `ins`, keeps text
    acceptSuggestion(doc, text, spans[1]!)
    expect(text.toString()).toBe("The crabwhelk hunts.")
    expect(listSuggestions(text, fileId, "main.typ")).toHaveLength(1)

    // Accept deletion -> removes text
    const remaining = listSuggestions(text, fileId, "main.typ")[0]!
    acceptSuggestion(doc, text, remaining)
    expect(text.toString()).toBe("The whelk hunts.")
    expect(listSuggestions(text, fileId, "main.typ")).toHaveLength(0)
  })

  it("rejects insertions and deletions and supports accept-all / reject-all", () => {
    const doc = new LoroDoc()
    configureTextStyles(doc)
    const fileId = createTextFile(doc, "main.typ", "Old New Keep")
    const text = (doc.getMap("files").get(fileId) as LoroMap).get("text") as LoroText
    text.mark({ start: 0, end: 4 }, DELETED, encodeMark({ id: "d1", author: "u1", time: 1 }))
    text.mark({ start: 4, end: 8 }, INSERTED, encodeMark({ id: "i1", author: "u1", time: 2 }))
    doc.commit()

    // Reject single insertion
    const ins = listSuggestions(text, fileId, "main.typ").find((s) => s.kind === "ins")!
    rejectSuggestion(doc, text, ins)
    expect(text.toString()).toBe("Old Keep")

    // Reject single deletion
    const del = listSuggestions(text, fileId, "main.typ").find((s) => s.kind === "del")!
    rejectSuggestion(doc, text, del)
    expect(text.toString()).toBe("Old Keep")
    expect(listSuggestions(text, fileId, "main.typ")).toHaveLength(0)

    // Add two suggestions and acceptAll
    text.mark({ start: 0, end: 4 }, DELETED, encodeMark({ id: "d2", author: "u1", time: 3 }))
    text.insert(4, "Fresh ")
    text.mark({ start: 4, end: 10 }, INSERTED, encodeMark({ id: "i2", author: "u1", time: 4 }))
    doc.commit()
    expect(acceptAllSuggestions(doc, projectFiles(doc))).toBe(2)
    expect(text.toString()).toBe("Fresh Keep")
    expect(listSuggestions(text, fileId, "main.typ")).toHaveLength(0)

    // Add two suggestions and rejectAll
    text.mark({ start: 0, end: 6 }, DELETED, encodeMark({ id: "d3", author: "u1", time: 5 }))
    text.insert(6, "Extra ")
    text.mark({ start: 6, end: 12 }, INSERTED, encodeMark({ id: "i3", author: "u1", time: 6 }))
    doc.commit()
    expect(rejectAllSuggestions(doc, projectFiles(doc))).toBe(2)
    expect(text.toString()).toBe("Fresh Keep")
    expect(listSuggestions(text, fileId, "main.typ")).toHaveLength(0)
  })

  it("coalesces overlapping ins + del spans and handles acceptAll / rejectAll cleanly", () => {
    const doc = new LoroDoc()
    configureTextStyles(doc)
    const fileId = createTextFile(doc, "main.typ", "Start 🦀hello world! End")
    const text = (doc.getMap("files").get(fileId) as LoroMap).get("text") as LoroText
    // "🦀hello world!" is UTF-16 6..20 (🦀 is 2 units). Mark it `ins` by u1, and mark "world" (14..19) `del` by u2.
    text.mark({ start: 6, end: 20 }, INSERTED, encodeMark({ id: "i1", author: "u1", time: 10 }))
    text.mark({ start: 14, end: 19 }, DELETED, encodeMark({ id: "d1", author: "u2", time: 20 }))
    doc.commit()

    // `listSuggestions` must coalesce the split `ins` run into ONE span.
    const spans = listSuggestions(text, fileId, "main.typ")
    expect(spans).toHaveLength(2)
    expect(spans.find((s) => s.kind === "ins")).toMatchObject({ id: "i1", from: 6, to: 20, text: "🦀hello world!" })
    expect(spans.find((s) => s.kind === "del")).toMatchObject({ id: "d1", from: 14, to: 19, text: "world" })

    // Projections with overlapping ins + del:
    const applied = projectTextInView(text, "applied")
    expect(applied.text).toBe("Start 🦀hello ! End")
    // "End" in applied is [16, 19) -> original UTF-16 [21, 24)
    expect(toOriginalRange(applied, 16, 19)).toEqual({ start: 21, end: 24 })

    const original = projectTextInView(text, "original")
    expect(original.text).toBe("Start  End")
    // "End" in original is [7, 10) -> original UTF-16 [21, 24)
    expect(toOriginalRange(original, 7, 10)).toEqual({ start: 21, end: 24 })

    // Test acceptAll on a fork: removes `ins` mark and deletes `del` ("world") -> "Start 🦀hello ! End"
    const docAccept = doc.fork()
    configureTextStyles(docAccept)
    expect(acceptAllSuggestions(docAccept, projectFiles(docAccept))).toBe(2)
    const tAccept = (docAccept.getMap("files").get(fileId) as LoroMap).get("text") as LoroText
    expect(tAccept.toString()).toBe("Start 🦀hello ! End")
    expect(listSuggestions(tAccept, fileId, "main.typ")).toHaveLength(0)

    // Test rejectAll on a fork: unmarks `del` and deletes `ins` ("🦀hello world!") -> "Start  End"
    const docReject = doc.fork()
    configureTextStyles(docReject)
    expect(rejectAllSuggestions(docReject, projectFiles(docReject))).toBe(2)
    const tReject = (docReject.getMap("files").get(fileId) as LoroMap).get("text") as LoroText
    expect(tReject.toString()).toBe("Start  End")
    expect(listSuggestions(tReject, fileId, "main.typ")).toHaveLength(0)
  })
})

describe("comment threads", () => {
  it("tracks Loro cursors across concurrent edits and marks deleted anchors as removed", () => {
    const doc = new LoroDoc()
    configureTextStyles(doc)
    const fileId = createTextFile(doc, "main.typ", "Hello world!")
    const text = (doc.getMap("files").get(fileId) as LoroMap).get("text") as LoroText

    const tid = createThread(doc, fileId, text, 6, 11, "u1", "Check wording", 100)
    let threads = listThreads(doc, projectFiles(doc))
    expect(threads).toHaveLength(1)
    expect(threads[0]).toMatchObject({
      id: tid,
      fileId,
      filePath: "main.typ",
      start: 6,
      end: 11,
      removed: false,
      quote: "world",
      resolved: false,
    })

    // Insert text before the anchor: cursors shift automatically.
    text.insert(0, "Prefix: ")
    doc.commit()
    threads = listThreads(doc, projectFiles(doc))
    expect(threads[0]!.start).toBe(14)
    expect(threads[0]!.end).toBe(19)
    expect(threads[0]!.removed).toBe(false)

    // Reply, edit, resolve.
    const replyId = replyThread(doc, tid, "u2", "Looks good", 200)!
    expect(replyId).toBeTruthy()
    expect(editMessage(doc, tid, replyId, "Looks great")).toBe(true)
    expect(setThreadResolved(doc, tid, true)).toBe(true)
    threads = listThreads(doc, projectFiles(doc))
    expect(threads[0]!.resolved).toBe(true)
    expect(threads[0]!.messages).toHaveLength(2)
    expect(threads[0]!.messages[1]).toMatchObject({ author: "u2", body: "Looks great", edited: true })

    // Delete the anchored text ("world"): both cursors collapse and `removed` becomes true.
    text.delete(14, 5)
    doc.commit()
    threads = listThreads(doc, projectFiles(doc))
    expect(threads[0]!.removed).toBe(true)
    expect(threads[0]!.quote).toBe("world")
  })
})

it("decides an explicit replacement as one operation and undoes only the last decision", async () => {
  const { Decisions, allSuggestions } = await import("./review")
  const { applySuggestedChangesToLoro } = await import("../editor/binding")
  const { ChangeSet } = await import("@codemirror/state")
  const doc = new LoroDoc()
  configureTextStyles(doc)
  createTextFile(doc, "main.typ", "Hello")
  const files = projectFiles(doc)
  const text = files[0]!.text!
  const decisions = new Decisions(doc)
  applySuggestedChangesToLoro(text, ChangeSet.of({ from: 0, to: 5, insert: "Hi" }, 5), "a")
  doc.commit({ origin: "cm:1" })
  const marks = allSuggestions(files)
  expect(marks).toHaveLength(2)
  expect(marks[0]!.opId).toBeTruthy()
  expect(marks[1]!.opId).toBe(marks[0]!.opId)
  expect(decisions.apply(files, "accept", marks[0]!.id)).toBe(2)
  expect(text.toString()).toBe("Hi")
  text.insert(2, "!")
  doc.commit({ origin: "cm:1" })
  expect(decisions.undo()).toBe(true)
  expect(text.toString()).toBe("HelloHi!")
  expect(decisions.undo()).toBe(false)
  expect(decisions.apply(files, "reject")).toBe(2)
  expect(text.toString()).toBe("Hello!")
  decisions.destroy()
})

it("never groups adjacent independently authored marks by time", async () => {
  const { groupSuggestions } = await import("./review")
  const same = { fileId: "f", filePath: "a.typ", author: "a", time: 5 }
  const parts = [
    { ...same, id: "a", kind: "ins" as const, from: 0, to: 1, text: "a" },
    { ...same, id: "b", kind: "del" as const, from: 1, to: 2, text: "b" },
  ]
  expect(groupSuggestions(parts)).toHaveLength(2)
  expect(groupSuggestions(parts.map((p) => ({ ...p, opId: "replacement" })))).toMatchObject([{ kind: "replace" }])
})
