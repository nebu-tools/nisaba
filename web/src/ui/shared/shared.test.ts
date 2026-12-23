import { describe, expect, it, vi } from "vitest"
import { defaults, editPrefs } from "../../workspace/prefs"
import { looks } from "./appearance"
import { diffLines, foldSame } from "./diff"
import { returning } from "./dom"
import { importedPaths, readFolder, toImport } from "./files"
import { bytes, cleanQuote, dayHeading, firstWords, initials, middle, needsReview, plural, shortDate, visibleText } from "./format"
import { manuscriptLabels, rankManuscripts, skipped, stripRoot } from "./manuscripts"
import { search, type Entry } from "./picker"
import { stepped } from "./PrefsForm"

vi.mock("../../loro", () => import("loro-crdt/nodejs"))

describe("words and dates", () => {
  const now = new Date(2026, 4, 14, 15, 0).getTime()
  it("shortens a date as it gets older", () => {
    expect(shortDate(new Date(2026, 4, 14, 14, 20).getTime(), now, "en-GB")).toBe("14:20")
    expect(shortDate(new Date(2026, 4, 13, 23, 59).getTime(), now, "en-GB")).toBe("Yesterday")
    expect(shortDate(new Date(2026, 4, 12).getTime(), now, "en-GB")).toBe("12 May")
    expect(shortDate(new Date(2025, 4, 12).getTime(), now, "en-GB")).toBe("12 May 2025")
    expect(dayHeading(now - 1000, now)).toBe("Today")
  })
  it("takes initials from the first and the last name", () => {
    expect(initials("Mara Lena Lindqvist")).toBe("ML")
    expect(initials("ada")).toBe("AD")
    expect(initials(" ")).toBe("?")
  })
  it("counts and sizes", () => {
    expect([plural(1, "edit"), plural(0, "edit"), plural(2, "person", "people")]).toEqual(["1 edit", "0 edits", "2 people"])
    expect([bytes(1), bytes(2048), bytes(1.5 * 1024 * 1024)]).toEqual(["1 byte", "2 KB", "1.5 MB"])
    expect([needsReview(1, 2), needsReview(0, 0)]).toEqual(["1 comment, 2 edits", "None"])
  })
  it("keeps the file name of a long path, within its length", () => {
    const short = middle("chapters/introduction/background/history.typ", 32)
    expect(short).toMatch(/^chapters.*…\/history\.typ$/)
    expect(short.length).toBeLessThanOrEqual(32)
    expect(middle("a/" + "x".repeat(80) + ".typ", 32)).toHaveLength(32)
  })
  it("shows a quote without its math markup", () => {
    expect(cleanQuote('($op("ESS") < 45\\%$ or $khat > 0.55$ for $d <= 30$)')).toBe("(ESS < 45% or khat > 0.55 for d ≤ 30)")
    expect(cleanQuote('$op("arg max", limits: #true) x\\_1 >= 2 != y$')).toBe("arg max x_1 ≥ 2 ≠ y")
    // A quote may begin or end inside the math, and an escaped dollar is a real one.
    expect(cleanQuote("x <= 3$, for US\\$5")).toBe("x ≤ 3, for US$5")
    expect(cleanQuote("Plain words, shop(1).")).toBe("Plain words, shop(1).")
  })
  it("names a passage, also one that is only space", () => {
    expect(firstWords("one two\n three four five six seven")).toBe("one two three four five six…")
    expect([visibleText(" "), visibleText("\n\n"), visibleText("a ")]).toEqual(["space", "line break", "a "])
  })
})

describe("manuscripts", () => {
  it("puts papers first", () => {
    expect(rankManuscripts(["lib.typ", "b/main.typ", "main.typ", "a/manuscript/main.typ", "refs.bib"]).map((r) => r.path)).toEqual([
      "a/manuscript/main.typ",
      "main.typ",
      "b/main.typ",
      "lib.typ",
    ])
  })
  it("tells papers apart by the shortest folder name", () => {
    const labels = manuscriptLabels(["01-jet/manuscript/main.typ", "02-jit/manuscript/main.typ", "x/draft/main.typ", "y/draft/main.typ", "main.typ"])
    expect([...labels.values()]).toEqual(["01-jet", "02-jit", "x/draft", "y/draft", "main.typ"])
  })
  it("falls back to the path when only a plain folder differs", () => {
    const labels = manuscriptLabels(["a/paper/main.typ", "a/src/main.typ"])
    expect(new Set(labels.values()).size).toBe(2)
  })
  it("leaves out what no paper needs", () => {
    expect(["node_modules/x.js", "a/.git/config", "a/.DS_Store", "a/main.typ"].map(skipped)).toEqual([true, true, true, false])
  })
  it("takes the name of the dropped folder off every path", () => {
    const { name, strip } = stripRoot(["thesis/main.typ", "thesis/ch/1.typ"])
    expect([name, strip("thesis/ch/1.typ")]).toEqual(["thesis", "ch/1.typ"])
    expect(stripRoot(["main.typ", "a/b.typ"]).name).toBeUndefined()
  })
})

describe("incoming files", () => {
  it("follows imports relative to the file and to the project", () => {
    expect(importedPaths("ch/one.typ", '#import "../lib.typ": x\n#include "/ch/two.typ"\n#import "@preview/cetz:0.3.0"')).toEqual(["lib.typ", "ch/two.typ"])
  })
  it("reads a folder: papers, helpers and what was left out", async () => {
    const at = (path: string, text = "") => ({ path, file: new File([text], path.split("/").at(-1)!) })
    const folder = await readFolder([at("p/main.typ", '#import "lib.typ": *'), at("p/lib.typ"), at("p/notes.typ"), at("p/.git/HEAD")])
    expect(folder).toMatchObject({ name: "p", skipped: 1, manuscripts: ["main.typ", "notes.typ"], others: ["lib.typ"] })
  })
  it("sends text as text and anything that is not UTF-8 as bytes", async () => {
    const files = await toImport([
      { path: "a.typ", file: new File(["Grüße"], "a.typ") },
      { path: "b.typ", file: new File([new Uint8Array([0xff, 0xfe])], "b.typ") },
      { path: "c.png", file: new File([new Uint8Array([1, 2])], "c.png") },
    ])
    expect(files).toEqual([
      { path: "a.typ", text: "Grüße" },
      { path: "b.typ", base64: "//4=" },
      { path: "c.png", base64: "AQI=" },
    ])
  })
})

describe("differences", () => {
  it("keeps line numbers of both sides", () => {
    expect(diffLines("a\nb\nc\n", "a\nx\nc\nd\n").map((l) => [l.kind, l.before, l.after, l.text])).toEqual([
      ["same", 1, 1, "a"],
      ["del", 2, undefined, "b"],
      ["ins", undefined, 2, "x"],
      ["same", 3, 3, "c"],
      ["ins", undefined, 4, "d"],
    ])
  })
  it("rebuilds both texts from the difference", () => {
    const a = "one\ntwo\nthree\ntwo\nfour",
      b = "two\nthree\nfive\ntwo\nfour\nsix"
    const lines = diffLines(a, b)
    const side = (skip: string) => lines.filter((l) => l.kind !== skip).map((l) => l.text).join("\n")
    expect([side("ins"), side("del")]).toEqual([a, b])
  })
  it("ignores line endings and folds what did not change", () => {
    expect(diffLines("a\r\nb\r\n", "a\nb\n").every((l) => l.kind === "same")).toBe(true)
    const text = Array.from({ length: 20 }, (_, i) => `line ${i}`)
    const rows = foldSame(diffLines(text.join("\n"), text.map((l, i) => (i === 10 ? "new" : l)).join("\n")))
    expect(rows[0]).toEqual({ kind: "gap", count: 7 })
    expect(rows.at(-1)).toEqual({ kind: "gap", count: 6 })
  })
})

describe("search", () => {
  const entry = (label: string, group = "Files", detail?: string): Entry => ({ value: label, label, group, ...(detail ? { detail } : {}) })
  const entries = [entry("chapters/notation.typ"), entry("notes.typ"), entry("annotate.typ"), entry("Export", "Project", "notes too")]
  it("wants every word and prefers the start of a name", () => {
    expect(search(entries, "not").map((e) => e.label)).toEqual(["notes.typ", "chapters/notation.typ", "annotate.typ", "Export"])
    expect(search(entries, "notes too").map((e) => e.label)).toEqual(["Export"])
    expect(search(entries, "nothing")).toEqual([])
  })
  it("survives characters that mean something in a pattern", () => {
    for (const text of ["(", "[a", "\\", "*", "-", "c++", "^", "a|b", "$x", "{1}", "/", "é-"]) expect(() => search(entries, text)).not.toThrow()
  })
  it("finds paths with hyphens, whole or from the middle", () => {
    const paths = [entry("01-jet-sheaf-atlas/manuscript/main.typ"), entry("foo-bar.typ"), entry("a/foo-bar.typ")]
    const found = (text: string) => search(paths, text).map((e) => e.label)
    expect(found("01-jet-sheaf-atlas/manuscript/main.typ")).toEqual(["01-jet-sheaf-atlas/manuscript/main.typ"])
    expect(found("foo-bar.typ")).toEqual(["foo-bar.typ", "a/foo-bar.typ"])
    expect(found("jet-sheaf")).toEqual(["01-jet-sheaf-atlas/manuscript/main.typ"])
  })
  it("shows the first ones when nothing is typed", () => expect(search(entries, " ", 2)).toHaveLength(2))
})

describe("how Nisaba looks", () => {
  const size = { key: "editorFontSize", min: 11, max: 20 } as const
  it("steps from the size that holds, not from the one a click was drawn with", () => {
    const larger = stepped(size, 1),
      smaller = stepped(size, -1)
    expect([larger, smaller, smaller, larger, larger].reduce(editPrefs, defaults).editorFontSize).toBe(defaults.editorFontSize + 1)
  })
  it("stops at the ends and leaves every other choice alone", () => {
    const small = { ...defaults, editorFontSize: 11, theme: "dark" as const }
    expect(editPrefs(small, stepped(size, -1))).toEqual(small)
    expect(editPrefs({ ...small, editorFontSize: 20 }, stepped(size, 1)).editorFontSize).toBe(20)
  })
  it("says what a command changed", () => {
    const dim = looks["dim-pages"]
    const dimmed = editPrefs(defaults, dim.edit)
    expect([dimmed.dimPagesInDark, dim.words(dimmed)]).toEqual([true, "Pages are dimmed in dark mode."])
    expect(dim.words(editPrefs(dimmed, dim.edit))).toBe("Pages stay white in dark mode.")
    expect(editPrefs(defaults, looks["theme-dark"].edit).theme).toBe("dark")
  })
})

describe("returning focus", () => {
  it("goes to the best place that is there", () => {
    expect(returning(["button", "desk"], undefined, undefined)).toBe("button")
    expect(returning([undefined, "desk"], "closing select", undefined)).toBe("desk")
    expect(returning([undefined, undefined], undefined, undefined)).toBe("stay")
  })
  it("comes again when something that closes took it away, and moves up when the best place is back", () => {
    expect(returning(["button", "desk"], undefined, "button")).toBe("button")
    expect(returning(["button", "desk"], "desk", "desk")).toBe("button")
    expect(returning(["button", "desk"], "button", "button")).toBe("stay")
  })
  it("never pulls back a person who went on", () => expect(returning(["button", "desk"], "search", "button")).toBe("moved"))
})
