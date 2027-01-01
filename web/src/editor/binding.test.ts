import { EditorState } from "@codemirror/state"
import { LoroDoc, LoroText, UndoManager } from "loro-crdt/nodejs"
import { describe, expect, it, vi } from "vitest"
import {
  applyChangesToLoro,
  applySuggestedChangesToLoro,
  cmToLoroOffset,
  loroToCmOffset,
  minimalDiff,
  stripCrlf,
} from "./binding"
import { linked, links } from "./decorations"
import { remoteCursors, showCursors } from "./presence"
import { DELETED, INSERTED, configureTextStyles, encodeMark, listSuggestions, textInView } from "../sync/review"

vi.mock("../loro", () => import("loro-crdt/nodejs"))

function makeState(raw: string): { doc: LoroDoc; text: LoroText; state: EditorState } {
  const doc = new LoroDoc()
  const text = doc.getText("t")
  text.insert(0, raw)
  doc.commit()
  const state = EditorState.create({
    doc: stripCrlf(raw),
    extensions: [EditorState.lineSeparator.of("\n")],
  })
  return { doc, text, state }
}

describe("CRLF offset mapping and editor binding", () => {
  it("maps offsets bidirectionally between Loro CRLF text and CodeMirror LF text", () => {
    const loro = "a\r\nb\r\nc"
    // Loro indices: 0='a', 1='\r', 2='\n', 3='b', 4='\r', 5='\n', 6='c', 7=end
    // CM indices:   0='a', 1='\n', 2='b', 3='\n', 4='c', 5=end
    expect(stripCrlf(loro)).toBe("a\nb\nc")
    expect(loroToCmOffset(loro, 0)).toBe(0)
    expect(loroToCmOffset(loro, 1)).toBe(1)
    expect(loroToCmOffset(loro, 2)).toBe(1)
    expect(loroToCmOffset(loro, 3)).toBe(2)
    expect(loroToCmOffset(loro, 4)).toBe(3)
    expect(loroToCmOffset(loro, 5)).toBe(3)
    expect(loroToCmOffset(loro, 6)).toBe(4)
    expect(loroToCmOffset(loro, 7)).toBe(5)

    expect(cmToLoroOffset(loro, 0)).toBe(0)
    expect(cmToLoroOffset(loro, 1)).toBe(1)
    expect(cmToLoroOffset(loro, 2)).toBe(3)
    expect(cmToLoroOffset(loro, 3)).toBe(4)
    expect(cmToLoroOffset(loro, 4)).toBe(6)
    expect(cmToLoroOffset(loro, 5)).toBe(7)
  })

  it("typing X after b in a\\r\\nb produces a\\nbX in CM and a\\r\\nbX in Loro", () => {
    const { text, state } = makeState("a\r\nb")
    const tr = state.update({ changes: { from: 3, to: 3, insert: "X" } })
    applyChangesToLoro(text, tr.changes)
    expect(tr.state.doc.toString()).toBe("a\nbX")
    expect(text.toString()).toBe("a\r\nbX")
    expect(stripCrlf(text.toString())).toBe(tr.state.doc.toString())
  })

  it("handles multi-line CRLF edits, newline inserts, deletes across CRLF, and multi-cursor edits", () => {
    const { text, state: s0 } = makeState("one\r\ntwo\r\nthree")
    // Insert a new line after "two" (CM offset 7) -> Loro should insert \r\n
    const tr1 = s0.update({ changes: { from: 7, to: 7, insert: "\nmid" } })
    applyChangesToLoro(text, tr1.changes)
    expect(tr1.state.doc.toString()).toBe("one\ntwo\nmid\nthree")
    expect(text.toString()).toBe("one\r\ntwo\r\nmid\r\nthree")

    // Multi-cursor edit: append "!" after "one" (CM 3) and "?" after "three" (CM 17)
    const tr2 = tr1.state.update({
      changes: [
        { from: 3, to: 3, insert: "!" },
        { from: 17, to: 17, insert: "?" },
      ],
    })
    applyChangesToLoro(text, tr2.changes)
    expect(tr2.state.doc.toString()).toBe("one!\ntwo\nmid\nthree?")
    expect(text.toString()).toBe("one!\r\ntwo\r\nmid\r\nthree?")

    // Delete across a CRLF boundary: delete "\ntwo\n" (CM 4..9)
    const tr3 = tr2.state.update({ changes: { from: 4, to: 9, insert: "" } })
    applyChangesToLoro(text, tr3.changes)
    expect(tr3.state.doc.toString()).toBe("one!mid\nthree?")
    expect(text.toString()).toBe("one!mid\r\nthree?")
  })

  it("maps remote CRLF inserts and deletes cleanly with minimalDiff", () => {
    const beforeCm = stripCrlf("a\r\nb")
    const afterRemoteInsert = stripCrlf("head\r\na\r\nb\r\ntail")
    const diff1 = minimalDiff(beforeCm, afterRemoteInsert)
    expect(diff1).toBeDefined()
    const s1 = EditorState.create({ doc: beforeCm, extensions: [EditorState.lineSeparator.of("\n")] })
    const s2 = s1.update({ changes: diff1! }).state
    expect(s2.doc.toString()).toBe("head\na\nb\ntail")

    // Remote delete of \r only (converting CRLF to LF) requires no CM change.
    expect(minimalDiff(stripCrlf("a\r\nb"), stripCrlf("a\nb"))).toBeUndefined()
  })

  it("maps diagnostic and presence cursor offsets accurately on CRLF documents", () => {
    const doc = new LoroDoc()
    const text = doc.getText("t")
    text.insert(0, "line1\r\n#broken\r\nline3")
    doc.commit()
    const raw = text.toString()
    // Diagnostic points to "#broken" in Loro offsets: 7..14
    const diagFrom = raw.indexOf("#broken")
    const diagTo = diagFrom + "#broken".length
    expect(diagFrom).toBe(7)
    expect(diagTo).toBe(14)
    const cmDoc = stripCrlf(raw)
    const cmFrom = loroToCmOffset(raw, diagFrom)
    const cmTo = loroToCmOffset(raw, diagTo)
    expect(cmDoc.slice(cmFrom, cmTo)).toBe("#broken")

    // Presence cursor at "line3" (CM offset 14 -> Loro offset 16)
    const cmPos = cmDoc.indexOf("line3")
    const loroPos = cmToLoroOffset(raw, cmPos)
    const cursor = text.getCursor(loroPos)!
    expect(raw.slice(doc.getCursorPos(cursor)!.offset)).toBe("line3")
    expect(loroToCmOffset(raw, doc.getCursorPos(cursor)!.offset)).toBe(cmPos)
  })

  it("direct typing at the right edge of a suggestion does not get absorbed into its ins mark", () => {
    const doc = new LoroDoc()
    configureTextStyles(doc)
    const text = doc.getText("t")
    text.insert(0, "Hello 🦀 world!")
    text.mark({ start: 6, end: 8 }, INSERTED, encodeMark({ id: "s1", author: "u_rev", time: 100 }))
    doc.commit()

    // 1. Direct typing right after the suggested astral emoji ("Hello 🦀| world!") stays plain.
    let state = EditorState.create({ doc: text.toString() })
    let tr = state.update({ changes: { from: 8, insert: " direct" } })
    applyChangesToLoro(text, tr.changes)
    doc.commit()

    expect(text.toString()).toBe("Hello 🦀 direct world!")
    expect(textInView(text, "original")).toBe("Hello  direct world!")
    const spans = listSuggestions(text, "f1", "main.typ")
    expect(spans).toHaveLength(1)
    expect(spans[0]).toMatchObject({ id: "s1", kind: "ins", text: "🦀" })

    // 2. Replacing plain text starting right after the suggestion also stays plain.
    state = EditorState.create({ doc: text.toString() })
    tr = state.update({ changes: { from: 8, to: 15, insert: " replaced" } })
    applyChangesToLoro(text, tr.changes)
    doc.commit()

    expect(text.toString()).toBe("Hello 🦀 replaced world!")
    expect(listSuggestions(text, "f1", "main.typ")).toMatchObject([{ id: "s1", text: "🦀" }])

    // 3. Direct typing strictly inside an `ins` span keeps the suggestion mark.
    const doc2 = new LoroDoc()
    configureTextStyles(doc2)
    const text2 = doc2.getText("t")
    text2.insert(0, "Hello brave world!")
    text2.mark({ start: 6, end: 11 }, INSERTED, encodeMark({ id: "s2", author: "u_rev", time: 100 }))
    doc2.commit()

    const s2 = EditorState.create({ doc: text2.toString() })
    const tr2 = s2.update({ changes: { from: 8, insert: "X" } })
    applyChangesToLoro(text2, tr2.changes)
    doc2.commit()
    expect(listSuggestions(text2, "f1", "main.typ")).toMatchObject([{ id: "s2", text: "brXave" }])
  })
})

describe("suggesting mode edits", () => {
  it("wraps inserts in ins, extends adjacent own ins, marks plain deletes as del, deletes own ins, and splits replacements", () => {
    const doc = new LoroDoc()
    configureTextStyles(doc)
    const text = doc.getText("t")
    text.insert(0, "The crab hunts.")
    doc.commit()

    // 1. Insert "big " before "crab"
    let state = EditorState.create({ doc: text.toString() })
    let tr = state.update({ changes: { from: 4, insert: "big " } })
    applySuggestedChangesToLoro(text, tr.changes, "u1", 100)
    doc.commit()
    expect(text.toString()).toBe("The big crab hunts.")
    let spans = listSuggestions(text, "f1", "main.typ")
    expect(spans).toHaveLength(1)
    expect(spans[0]).toMatchObject({ kind: "ins", author: "u1", text: "big " })

    // 2. Extend adjacent own ins by typing "red " right after "big "
    state = EditorState.create({ doc: text.toString() })
    tr = state.update({ changes: { from: 8, insert: "red " } })
    applySuggestedChangesToLoro(text, tr.changes, "u1", 200)
    doc.commit()
    spans = listSuggestions(text, "f1", "main.typ")
    expect(spans).toHaveLength(1)
    expect(spans[0]).toMatchObject({ kind: "ins", author: "u1", text: "big red " })

    // 3. Delete inside own ins ("red ") -> actually removes text
    state = EditorState.create({ doc: text.toString() })
    tr = state.update({ changes: { from: 8, to: 12 } })
    const cursorAfterOwnDel = applySuggestedChangesToLoro(text, tr.changes, "u1", 300)
    doc.commit()
    expect(cursorAfterOwnDel).toBeUndefined()
    expect(text.toString()).toBe("The big crab hunts.")

    // 4. Replace plain "crab" with "whelk" -> marks "crab" del and inserts "whelk" ins after it
    state = EditorState.create({ doc: text.toString() })
    tr = state.update({ changes: { from: 8, to: 12, insert: "whelk" } })
    const cursorAfterReplace = applySuggestedChangesToLoro(text, tr.changes, "u1", 400)
    doc.commit()
    expect(text.toString()).toBe("The big crabwhelk hunts.")
    expect(cursorAfterReplace).toBe(17)
    expect(textInView(text, "applied")).toBe("The big whelk hunts.")
    expect(textInView(text, "original")).toBe("The crab hunts.")
  })

  it("handles CRLF documents cleanly in suggesting mode", () => {
    const doc = new LoroDoc()
    configureTextStyles(doc)
    const text = doc.getText("t")
    text.insert(0, "one\r\ntwo\r\nthree")
    doc.commit()

    const cm = stripCrlf(text.toString())
    const state = EditorState.create({ doc: cm, extensions: [EditorState.lineSeparator.of("\n")] })
    const tr = state.update({ changes: { from: 4, to: 7, insert: "TWO" } })
    applySuggestedChangesToLoro(text, tr.changes, "u1", 100)
    doc.commit()
    expect(text.toString()).toBe("one\r\ntwoTWO\r\nthree")
    expect(textInView(text, "applied")).toBe("one\r\nTWO\r\nthree")
    expect(textInView(text, "original")).toBe("one\r\ntwo\r\nthree")
  })

  it("typing inside or beside a del mark gives the new text only ins and never inherits del", () => {
    const doc = new LoroDoc()
    configureTextStyles(doc)
    const text = doc.getText("t")
    text.insert(0, "Hello world!")
    text.mark({ start: 6, end: 11 }, DELETED, encodeMark({ id: "d_other", author: "u2", time: 50 }))
    doc.commit()

    // 1. Type "NEW" strictly inside `del` ("wo|rld", offset 8)
    let state = EditorState.create({ doc: text.toString() })
    let tr = state.update({ changes: { from: 8, insert: "NEW" } })
    applySuggestedChangesToLoro(text, tr.changes, "u1", 100)
    doc.commit()

    expect(text.toString()).toBe("Hello woNEWrld!")
    // "NEW" must appear in `applied` (not hidden by an inherited `del` mark!)
    expect(textInView(text, "applied")).toBe("Hello NEW!")
    expect(textInView(text, "original")).toBe("Hello world!")

    // Verify deltas directly: "NEW" has `ins` by u1 and NO `del`
    const newDelta = text.toDelta().find((d) => d.insert === "NEW")
    expect(newDelta).toBeDefined()
    expect(newDelta?.attributes?.[INSERTED]).toBeTruthy()
    expect(newDelta?.attributes?.[DELETED]).toBeFalsy()

    // 2. Continue typing "!" right after "NEW" (at offset 11, between own `ins` and remaining `del` "rld")
    state = EditorState.create({ doc: text.toString() })
    tr = state.update({ changes: { from: 11, insert: "!" } })
    applySuggestedChangesToLoro(text, tr.changes, "u1", 110)
    doc.commit()
    expect(textInView(text, "applied")).toBe("Hello NEW!!")
    expect(textInView(text, "original")).toBe("Hello world!")

    // 3. Type at start boundary (offset 6) and end boundary (offset 15) of `del`
    state = EditorState.create({ doc: text.toString() })
    tr = state.update({ changes: { from: 6, insert: "A" } })
    applySuggestedChangesToLoro(text, tr.changes, "u1", 120)
    doc.commit()
    expect(textInView(text, "applied")).toBe("Hello ANEW!!")
    expect(textInView(text, "original")).toBe("Hello world!")

    state = EditorState.create({ doc: text.toString() })
    tr = state.update({ changes: { from: 16, insert: "Z" } })
    applySuggestedChangesToLoro(text, tr.changes, "u1", 130)
    doc.commit()
    expect(textInView(text, "applied")).toBe("Hello ANEW!Z!")
    expect(textInView(text, "original")).toBe("Hello world!")
  })

  it("handles backspace inside del and mixed-selection delete/replace across plain, own ins, other ins, and del", () => {
    const doc = new LoroDoc()
    configureTextStyles(doc)
    const text = doc.getText("t")
    // Layout: "AA" (plain 0..2) + "BB" (own ins u1 2..4) + "CC" (other ins u2 4..6) + "DDDD" (del u2 6..10) + "EE" (plain 10..12)
    text.insert(0, "AABBCCDDDDEE")
    text.mark({ start: 2, end: 4 }, INSERTED, encodeMark({ id: "i_u1", author: "u1", time: 10 }))
    text.mark({ start: 4, end: 6 }, INSERTED, encodeMark({ id: "i_u2", author: "u2", time: 20 }))
    text.mark({ start: 6, end: 10 }, DELETED, encodeMark({ id: "d_u2", author: "u2", time: 30 }))
    doc.commit()

    // 1. Backspace a single char inside existing `del` ("DDDD", offset 7..8):
    //    must keep text, not overwrite u2's del mark, and return desiredCursor = 7.
    let state = EditorState.create({ doc: text.toString() })
    let tr = state.update({ changes: { from: 7, to: 8 } })
    const cur1 = applySuggestedChangesToLoro(text, tr.changes, "u1", 40)
    doc.commit()
    expect(cur1).toBe(7)
    expect(text.toString()).toBe("AABBCCDDDDEE")
    expect(listSuggestions(text, "f1", "main.typ").filter((s) => s.kind === "del")).toHaveLength(1)

    // 2. Replace selection [1..8] ("A" + "BB" + "CC" + "DD", ending strictly inside `del` "DDDD") with "XYZ":
    //    - "A" (plain) -> marked del by u1
    //    - "BB" (own ins) -> deleted
    //    - "CC" (other ins) -> kept, marked del by u1
    //    - "DD" (first half of u2's del) -> kept with u2's del untouched
    //    - "XYZ" -> inserted after "DD" (strictly inside u2's del!), unmarked `del`, marked `ins` by u1!
    state = EditorState.create({ doc: text.toString() })
    tr = state.update({ changes: { from: 1, to: 8, insert: "XYZ" } })
    const cur2 = applySuggestedChangesToLoro(text, tr.changes, "u1", 50)
    doc.commit()

    expect(text.toString()).toBe("AACCDDXYZDDEE")
    expect(cur2).toBe(9)
    expect(textInView(text, "applied")).toBe("AXYZEE")
    expect(textInView(text, "original")).toBe("AADDDDEE")

    const xyzDelta = text.toDelta().find((d) => d.insert === "XYZ")
    expect(xyzDelta?.attributes?.[INSERTED]).toBeTruthy()
    expect(xyzDelta?.attributes?.[DELETED]).toBeFalsy()
  })

  it("advances cursor past kept del text on forward delete so repeated Delete does not get stuck", () => {
    const doc = new LoroDoc()
    configureTextStyles(doc)
    const text = doc.getText("t")
    text.insert(0, "Hello")
    doc.commit()

    // Forward delete 'H' (0..1): marks 'H' del and advances cursor to 1
    let state = EditorState.create({ doc: text.toString() })
    let tr = state.update({ changes: { from: 0, to: 1 } })
    const cur1 = applySuggestedChangesToLoro(text, tr.changes, "u1", 10, text.toString(), true)
    doc.commit()
    expect(cur1).toBe(1)

    // Repeated forward delete at 1 ('e', 1..2): marks 'e' del and advances cursor to 2
    state = EditorState.create({ doc: text.toString() })
    tr = state.update({ changes: { from: 1, to: 2 } })
    const cur2 = applySuggestedChangesToLoro(text, tr.changes, "u1", 20, text.toString(), true)
    doc.commit()
    expect(cur2).toBe(2)
    expect(textInView(text, "applied")).toBe("llo")

    // Backward delete at 2..3 ('l') places cursor before kept del text (at 2)
    state = EditorState.create({ doc: text.toString() })
    tr = state.update({ changes: { from: 2, to: 3 } })
    const curBack = applySuggestedChangesToLoro(text, tr.changes, "u1", 30, text.toString(), false)
    doc.commit()
    expect(curBack).toBe(2)
  })
})

describe("decoration range clamping and per-file undo isolation", () => {
  it("clamps out-of-bounds linked ranges and remote cursor offsets without throwing", () => {
    let state = EditorState.create({ doc: "abc", extensions: [links, remoteCursors] })
    const fakeView = {
      dispatch(spec: Parameters<EditorState["update"]>[0]) {
        state = state.update(spec).state
      },
    } as unknown as Parameters<typeof showCursors>[0]
    expect(() => {
      state = state.update({ effects: linked.of({ from: -5, to: 999 }) }).state
      state = state.update({ effects: linked.of({ from: 50, to: 100 }) }).state
      showCursors(fakeView, [{ name: "Ada", color: 1, anchor: -10, head: 999 }])
    }).not.toThrow()
    expect(state.field(links).size).toBeGreaterThan(0)
  })

  it("pausing an UndoManager isolates per-file undo history across file switches", () => {
    const doc = new LoroDoc()
    const a = doc.getText("a")
    const b = doc.getText("b")
    doc.commit()

    const undoA = new UndoManager(doc, { mergeInterval: 0, maxUndoSteps: 50 })
    a.insert(0, "alpha")
    doc.commit({ origin: "cm:1" })
    // Switch away from A: pause undoA and edit B
    undoA.pause()
    const undoB = new UndoManager(doc, { mergeInterval: 0, maxUndoSteps: 50 })
    b.insert(0, "beta")
    doc.commit({ origin: "cm:2" })
    // Switch back to A: pause undoB and resume undoA
    undoB.pause()
    undoA.resume()

    expect(undoA.canUndo()).toBe(true)
    expect(undoA.undo()).toBe(true)
    expect(a.toString()).toBe("")
    // File B is untouched by undoing in file A!
    expect(b.toString()).toBe("beta")
    undoA.free()
    undoB.free()
  })
})
