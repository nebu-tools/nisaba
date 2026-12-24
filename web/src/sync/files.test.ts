import { LoroDoc } from "loro-crdt/nodejs"
import { describe, expect, it, vi } from "vitest"
import { FileIndex, buildTree, createTextFile, deleteFiles, isTextPath, moveFile, moveFolder, pathProblem, projectFiles } from "./files"
import { indexStates } from "../preview/feed"
import { INSERTED, allSuggestions, configureTextStyles } from "./review"

vi.mock("../loro", () => import("loro-crdt/nodejs"))

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

function project(...paths: string[]): { doc: LoroDoc; ids: Record<string, string> } {
  const doc = new LoroDoc()
  const ids: Record<string, string> = {}
  for (const path of paths) ids[path] = createTextFile(doc, path, `text of ${path}`)
  return { doc, ids }
}

describe("project files", () => {
  it("creates, renames, moves and deletes files as changes to the document", () => {
    const { doc, ids } = project("main.typ", "chapters/one.typ", "chapters/two.typ")
    expect(projectFiles(doc).map((f) => f.path)).toEqual(["chapters/one.typ", "chapters/two.typ", "main.typ"])
    moveFile(doc, ids["main.typ"]!, "book.typ")
    moveFolder(doc, "chapters", "parts/first")
    expect(projectFiles(doc).map((f) => f.path)).toEqual(["book.typ", "parts/first/one.typ", "parts/first/two.typ"])
    // A move keeps the text and the id.
    expect(
      projectFiles(doc)
        .find((f) => f.id === ids["chapters/one.typ"])
        ?.text?.toString(),
    ).toBe("text of chapters/one.typ")
    deleteFiles(doc, [ids["chapters/two.typ"]!])
    expect(projectFiles(doc).map((f) => f.path)).toEqual(["book.typ", "parts/first/one.typ"])
  })

  it("syncs a rename to another replica without losing text typed there meanwhile", () => {
    const { doc, ids } = project("notes.typ")
    const other = new LoroDoc()
    other.import(doc.export({ mode: "snapshot" }))
    moveFile(doc, ids["notes.typ"]!, "renamed.typ")
    projectFiles(other)[0]!.text!.insert(0, "typed elsewhere. ")
    other.commit()
    doc.import(other.export({ mode: "update" }))
    other.import(doc.export({ mode: "update" }))
    for (const d of [doc, other]) {
      expect(projectFiles(d).map((f) => [f.path, f.text?.toString()])).toEqual([["renamed.typ", "typed elsewhere. text of notes.typ"]])
    }
  })

  it("refuses the paths the server refuses", () => {
    for (const bad of ["", "/abs.typ", "a//b.typ", "a/", "./a.typ", "a/../b.typ", "a\\b.typ", "a\u0007.typ", "x".repeat(513)]) {
      expect(pathProblem(bad), bad).toBeTypeOf("string")
    }
    for (const good of ["main.typ", "chapters/tides.typ", "ünï cödé/файл.typ", "x".repeat(512)]) {
      expect(pathProblem(good), good).toBeUndefined()
    }
  })

  it("knows which uploads are text", () => {
    expect(["main.typ", "refs.bib", "data.CSV", "notes.md"].every(isTextPath)).toBe(true)
    expect(["fig.png", "fig.svg", "font.otf", "noext"].some(isTextPath)).toBe(false)
  })

  it("builds a tree with folders first and marks two files with one path", () => {
    const { doc } = project("b.typ", "a/z.typ", "a/b/c.typ", "a10.typ", "a2.typ")
    createTextFile(doc, "b.typ", "another")
    const tree = buildTree(projectFiles(doc))
    expect(tree.map((n) => n.name)).toEqual(["a", "a2.typ", "a10.typ", "b.typ", "b.typ"])
    expect(tree[0]!.children.map((n) => n.path)).toEqual(["a/b", "a/z.typ"])
    expect(tree.filter((n) => n.conflict).length).toBe(2)
    expect(tree[1]!.conflict).toBeUndefined()
  })
})

describe("the file index", () => {
  it("reads a text again only after it changed", async () => {
    const { doc, ids } = project("main.typ", "other.typ")
    const index = new FileIndex(doc)
    const main = ids["main.typ"]!
    const other = ids["other.typ"]!
    const first = index.read(other)
    expect(index.rev(main)).toBe(0)
    const changes: { tree: boolean; texts: string[] }[] = []
    index.subscribe((c) => changes.push(c))
    index.get(main)!.text!.insert(0, "x")
    doc.commit()
    await flush()
    expect(changes).toEqual([{ tree: false, texts: [main] }])
    expect(index.rev(main)).toBe(1)
    expect(index.read(main)).toBe("xtext of main.typ")
    // The untouched file gives back the very same string, so nothing compares or copies it.
    expect(index.read(other)).toBe(first)
    expect(index.rev(other)).toBe(0)
  })

  it("follows files that come, move and go", async () => {
    const { doc, ids } = project("main.typ")
    const index = new FileIndex(doc)
    expect(index.list().map((f) => f.path)).toEqual(["main.typ"])
    const added = createTextFile(doc, "new.typ", "hello")
    await flush()
    expect(index.list().map((f) => f.path)).toEqual(["main.typ", "new.typ"])
    expect(index.read(added)).toBe("hello")
    moveFile(doc, added, "moved.typ")
    deleteFiles(doc, [ids["main.typ"]!])
    await flush()
    expect(index.list().map((f) => f.path)).toEqual(["moved.typ"])
    expect(index.read(ids["main.typ"]!)).toBeUndefined()
    expect(index.at("moved.typ")?.id).toBe(added)
  })

  it("lists suggestions as they are in the document and reads only changed files again", async () => {
    const { doc, ids } = project("a.typ", "b.typ")
    configureTextStyles(doc)
    const suggest = (path: string, start: number) => {
      const mark = JSON.stringify({ id: `${path}.${start}`, author: "u", time: 1 })
      projectFiles(doc)
        .find((f) => f.id === ids[path])!
        .text!.mark({ start, end: start + 2 }, INSERTED, mark)
      doc.commit()
    }
    suggest("a.typ", 0)
    suggest("b.typ", 0)
    const index = new FileIndex(doc)
    const current = async () => {
      await flush()
      expect(index.suggestions()).toEqual(allSuggestions(index.list()))
      return index.suggestions()
    }
    const before = await current()
    expect(before.map((s) => s.filePath)).toEqual(["a.typ", "b.typ"])
    suggest("a.typ", 4)
    const after = await current()
    expect(after).toHaveLength(3)
    expect(after[2]).toBe(before[1])
    moveFile(doc, ids["b.typ"]!, "c.typ")
    expect((await current()).map((s) => s.filePath)).toEqual(["a.typ", "a.typ", "c.typ"])
    deleteFiles(doc, [ids["a.typ"]!])
    expect(await current()).toHaveLength(1)
  })

  it("gives the preview one file per path and reads text only on demand", async () => {
    const { doc } = project("main.typ")
    createTextFile(doc, "main.typ", "the second one")
    const index = new FileIndex(doc)
    const spy = vi.spyOn(index, "read")
    const states = indexStates(index)
    expect(states.map((s) => s.path)).toEqual(["main.typ"])
    expect(spy).not.toHaveBeenCalled()
    expect(states[0]!.text).toMatch(/main\.typ|the second one/)
    expect(spy).toHaveBeenCalledTimes(1)
  })
})

it("ranks manuscript entrypoints across a multi-paper repository", async () => {
  const { entrypoints, validatePaths } = await import("./files")
  expect(
    entrypoints(["a.typ", "b/manuscript/main.typ", "c/main.typ", "a/manuscript/main.typ", "data.csv"].map((path) => ({ path }))),
  ).toEqual(["a/manuscript/main.typ", "b/manuscript/main.typ", "c/main.typ", "a.typ"])
  expect(() => validatePaths(["a/b", "a"])).toThrow()
  expect(() => validatePaths(["a", "a"])).toThrow()
})
