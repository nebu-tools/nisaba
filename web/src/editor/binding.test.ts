import { EditorState } from "@codemirror/state"
import { LoroDoc, LoroText } from "loro-crdt/nodejs"
import { describe, expect, it, vi } from "vitest"
import {
  applyChangesToLoro,
  applySuggestedChangesToLoro,
  cmToLoroOffset,
  loroToCmOffset,
  minimalDiff,
  stripCrlf,
} from "./binding"
import { configureTextStyles, listSuggestions, textInView } from "../sync/review"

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
})
