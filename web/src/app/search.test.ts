import { LoroDoc, LoroText } from "loro-crdt/nodejs"
import { describe, expect, it, vi } from "vitest"
import { MATCH_LIMIT, headings, rank, replaceAll, searchFiles, type SearchOptions } from "./search"

vi.mock("../loro", () => import("loro-crdt/nodejs"))

const plain: SearchOptions = { caseSensitive: false, wholeWord: false, regex: false }
const files = [
  { id: "1", path: "main.typ", text: "= Tides\nThe tide turns.\nLow tide at noon.\n" },
  { id: "2", path: "chapters/crabs.typ", text: "Crabs hide at low Tide.\nA cost of 3.50 (net).\n" },
]

describe("search across the project", () => {
  it("finds every match with its file, line and offsets", () => {
    const result = searchFiles(files, "tide", plain)
    expect(result.total).toBe(4)
    expect(result.files.map((f) => [f.path, f.matches.map((m) => m.line)])).toEqual([
      ["main.typ", [1, 2, 3]],
      ["chapters/crabs.typ", [1]],
    ])
    const second = result.files[0]!.matches[1]!
    expect(files[0]!.text.slice(second.from, second.to)).toBe("tide")
    expect(second.preview.slice(second.previewFrom, second.previewTo)).toBe("tide")
    expect(second.preview).toBe("The tide turns.")
  })

  it("honours case, whole words and regular expressions", () => {
    expect(searchFiles(files, "Tide", { ...plain, caseSensitive: true }).total).toBe(2)
    expect(searchFiles(files, "tide", { ...plain, wholeWord: true }).total).toBe(3)
    expect(searchFiles(files, "t[iu]", { ...plain, regex: true }).total).toBe(5)
    // Without the regex option the query is taken as written.
    expect(searchFiles(files, "3.50 (net)", plain).total).toBe(1)
    expect(searchFiles(files, ".", plain).total).toBe(5)
  })

  it("reports a broken regular expression and an empty query without failing", () => {
    expect(searchFiles(files, "(", { ...plain, regex: true }).error).toBeTypeOf("string")
    expect(searchFiles(files, "", plain)).toEqual({ files: [], total: 0, capped: false })
    expect(searchFiles(files, "x*", { ...plain, regex: true }).total).toBe(0)
  })

  it("stops at the limit and says so", () => {
    const result = searchFiles([{ id: "1", path: "a", text: "a".repeat(MATCH_LIMIT + 50) }], "a", plain)
    expect(result).toMatchObject({ total: MATCH_LIMIT, capped: true })
  })

  it("counts offsets in UTF-16, as the editor does", () => {
    const text = "🦀 crab\nñandú 🦀 crab"
    const m = searchFiles([{ id: "1", path: "a", text }], "crab", plain).files[0]!.matches
    expect(m.map((x) => text.slice(x.from, x.to))).toEqual(["crab", "crab"])
    expect(m[1]!.line).toBe(2)
  })

  it("replaces every match in every file as one change", () => {
    const doc = new LoroDoc()
    const texts = files.map((f) => {
      const text = doc.getMap("files").setContainer(f.id, new LoroText())
      text.insert(0, f.text)
      return text
    })
    doc.commit()
    const before = doc.oplogVersion()
    let commits = 0
    doc.subscribeLocalUpdates(() => commits++)
    expect(replaceAll(doc, texts, "tide", "swell", plain)).toBe(4)
    expect(commits).toBe(1)
    expect(texts[0]!.toString()).toBe("= swells\nThe swell turns.\nLow swell at noon.\n")
    expect(texts[1]!.toString()).toContain("low swell.")
    expect(doc.oplogVersion().compare(before)).toBe(1)
    expect(replaceAll(doc, texts, "(\\d+)\\.(\\d+)", "$2,$1", { ...plain, regex: true })).toBe(1)
    expect(texts[1]!.toString()).toContain("A cost of 50,3 (net).")
    expect(replaceAll(doc, texts, "nothing here", "x", plain)).toBe(0)
    expect(commits).toBe(2)
  })

  it("advances past zero-width matches on surrogate pairs without hanging", () => {
    const emojiFiles = [{ id: "1", path: "emoji.typ", text: "😀x" }]
    const result = searchFiles(emojiFiles, "^|x", { ...plain, regex: true })
    expect(result.total).toBe(1)
    expect(result.files[0]!.matches[0]).toMatchObject({ from: 2, to: 3 })

    // Also verify end-of-string zero-width match on a surrogate pair and replaceAll.
    expect(searchFiles([{ id: "1", path: "e.typ", text: "😀" }], "$", { ...plain, regex: true }).total).toBe(0)
    const doc = new LoroDoc()
    const text = doc.getMap("files").setContainer("1", new LoroText())
    text.insert(0, "😀x")
    doc.commit()
    expect(replaceAll(doc, [text], "^|x", "Y", { ...plain, regex: true })).toBe(1)
    expect(text.toString()).toBe("😀Y")
  })

  it("preserves lookarounds, word boundaries, and $ substitutions in regex replaceAll", () => {
    const run = (input: string, query: string, replacement: string): { count: number; output: string } => {
      const doc = new LoroDoc()
      const text = doc.getMap("files").setContainer("1", new LoroText())
      text.insert(0, input)
      doc.commit()
      const count = replaceAll(doc, [text], query, replacement, { ...plain, regex: true })
      return { count, output: text.toString() }
    }

    // Lookbehind context
    expect(run("ab", "(?<=a)b", "X")).toEqual({ count: 1, output: "aX" })
    // Lookahead context
    expect(run("ab", "a(?=b)", "X")).toEqual({ count: 1, output: "Xb" })
    // Word boundaries
    expect(run("cat scatter cat", "\\bcat\\b", "dog")).toEqual({ count: 2, output: "dog scatter dog" })
    // Numbered and named captures
    expect(run("foo-bar", "(?<first>\\w+)-(?<second>\\w+)", "$<second>_$<first> ($1/$2)")).toEqual({
      count: 1,
      output: "bar_foo (foo/bar)",
    })
    // $$, $&, $`, $'
    expect(run("xay", "a", "$$|$&|$`|$'")).toEqual({ count: 1, output: "x$|a|x|yy" })
  })
})

describe("the outline", () => {
  it("lists headings with their level, line and place, without labels", () => {
    const text = "= One\ntext == not a heading\n\n== Two <sec:two>\n  === Three\n=\n=NoSpace\n"
    expect(headings(text)).toEqual([
      { level: 1, title: "One", from: 0, line: 1 },
      { level: 2, title: "Two", from: text.indexOf("== Two"), line: 4 },
      { level: 3, title: "Three", from: text.indexOf("  === Three"), line: 5 },
    ])
  })
})

describe("ranking in the palette", () => {
  it("keeps the order without a query and drops what does not match", () => {
    const items = ["chapters/tides.typ", "main.typ", "refs.bib"]
    expect(rank(items, "", (x) => x)).toEqual(items)
    expect(rank(items, "zzz", (x) => x)).toEqual([])
  })

  it("puts word starts and runs first", () => {
    const items = ["Download the PDF", "Show the files", "Go to a file", "Find and replace in the file"]
    expect(rank(items, "file", (x) => x)[0]).toBe("Go to a file")
    expect(rank(items, "pdf", (x) => x)).toEqual(["Download the PDF"])
    expect(rank(["chapters/ch01.typ", "main.typ"], "mt", (x) => x)[0]).toBe("main.typ")
  })
})
