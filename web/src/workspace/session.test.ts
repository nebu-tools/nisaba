import { LoroDoc } from "loro-crdt/nodejs"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Project } from "../api/api.gen"
import type { Query } from "../compiler/protocol"
import type { PreviewEvents } from "../preview/preview"
import { FileIndex } from "../sync/files"
import { configureTextStyles, Decisions } from "../sync/review"
import { StudioSession } from "./session"

vi.mock("../loro", () => import("loro-crdt/nodejs"))

/** The typesetter as the session sees it: a layout answers queries only once it is there. */
class FakePreview {
  static last: FakePreview
  layout = 1
  private ready = Promise.resolve()
  private finish = () => {}
  constructor(
    _node: unknown,
    readonly index: FileIndex,
    _project: string,
    readonly events: PreviewEvents,
  ) {
    FakePreview.last = this
  }
  setEntry() {}
  setView() {}
  setZoom() {}
  destroy() {}
  changed() {
    this.ready = new Promise((done) => (this.finish = done))
  }
  /** The next layout arrives. */
  typeset() {
    this.finish()
    this.events.pages(1)
  }
  /** Comment lines have no place on the pages. */
  async pointsAt(path: string, offset: number) {
    await this.ready
    const before = this.index.read(this.index.at(path)!.id)!.slice(0, offset)
    return before.slice(before.lastIndexOf("\n") + 1).startsWith("//") ? [] : [{ page: 0, x: 0, y: offset }]
  }
  async query(q: Query) {
    await this.ready
    if (q.type !== "range-rects") return []
    return [{ page: 0, x: 0, y: q.start, width: 10, height: 10 }]
  }
}
vi.mock("../preview/preview", () => ({
  get Preview() {
    return FakePreview
  },
}))
vi.mock("../sync/session", () => ({
  ProjectSession: class {
    unsent = false
    sync
    index
    decisions
    presence = {
      subscribe: () => () => {},
      people: () => [],
      cursors: () => [],
      place: (_peer: string, _length: (file: string) => number | undefined): { file: string; offset?: number } | undefined => undefined,
      setLocal: () => {},
    }
    constructor() {
      const doc = new LoroDoc()
      configureTextStyles(doc)
      this.sync = { doc, subscribe: () => () => {}, status: () => ({ access: "write", link: { kind: "live" }, changes: "saved" }) }
      this.index = new FileIndex(doc)
      this.decisions = new Decisions(doc)
    }
    destroy() {
      this.index.destroy()
    }
  },
}))

const settled = () => new Promise((done) => setTimeout(done, 0))

describe("a studio session", () => {
  let studio: StudioSession
  let main: string
  let lib: string
  const text = "One two three. Four five six."
  const at = (word: string) => {
    const from = studio.read(main)!.indexOf(word)
    const { rev } = studio.snapshot().files.find((f) => f.id === main)!
    return { fileId: main, fileRev: rev, from, to: from + word.length }
  }
  const placed = () => [...studio.snapshot().places.keys()].sort()
  const type = (insert: string) => {
    const file = FakePreview.last.index.get(main)!
    file.text!.insert(0, insert)
    studio["session"].sync.doc.commit()
  }
  beforeEach(async () => {
    vi.stubGlobal("document", { createElement: () => ({ remove() {}, querySelectorAll: () => [], closest: () => null }) })
    vi.stubGlobal("cancelAnimationFrame", () => {})
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} })
    studio = new StudioSession({ id: "p", role: "owner", entrypoint: "main.typ" } as Project, { id: "me", name: "Me" })
    main = studio.create("main.typ", text)
    lib = studio.create("lib.typ", "#let x = 1")
    studio["session"].sync.doc.commit()
    await settled()
    await studio.outline("main.typ")
  })
  afterEach(() => {
    studio.destroy()
    vi.unstubAllGlobals()
  })

  describe("places of notes", () => {
    let comment: string
    let edit: string
    beforeEach(async () => {
      comment = studio.comment(at("two"), "Why?")!
      await settled()
      studio.suggest(at("Four"), "Three")
      await settled()
      FakePreview.last.typeset()
      await settled()
      edit = studio.snapshot().suggestions[0]!.id
      expect(placed()).toEqual([comment, ...studio.snapshot().suggestions.map((s) => s.id)].sort())
    })
    it("stay while the text changes, until the next layout has better ones", async () => {
      const before = studio.snapshot().places.get(comment)!
      const all = placed()
      type("More. ")
      await settled()
      expect(placed()).toEqual(all)
      expect(studio.snapshot().places.get(comment)).toEqual(before)
      FakePreview.last.typeset()
      await settled()
      expect(placed()).toEqual(all)
      expect(studio.snapshot().places.get(comment)!.y).toBe(before.y + "More. ".length)
    })
    it("go at once with a withdrawn edit or a resolved comment, and only with those", async () => {
      studio.withdraw(edit)
      await settled()
      expect(placed()).toEqual([comment])
      studio.resolve(comment, true)
      await settled()
      expect(placed()).toEqual([])
    })
    it("survive a change of the zoom", async () => {
      const all = placed()
      studio.zoom(0.67)
      await settled()
      expect(placed()).toEqual(all)
    })
    it("are forgotten with another view or manuscript", () => {
      studio.setView("applied")
      expect(placed()).toEqual([])
    })
  })

  describe("a new edit at the cursor", () => {
    beforeEach(async () => {
      vi.stubGlobal("requestAnimationFrame", (f: () => void) => (f(), 1))
      studio.open(main)
      type("// check\n")
      await settled()
      FakePreview.last.typeset()
      await settled()
    })
    const select = async (from: number, to = from) => {
      studio["cursor"](1, 1, to - from, from, to)
      await settled()
    }
    const insert = async (from: number) => {
      studio.suggest({ ...at("Four"), from, to: from }, "new ")
      await settled()
      return studio.snapshot().suggestions[0]!.id
    }
    it("stands there at once, and where the next layout puts it", async () => {
      const { from } = at("Four")
      await select(from)
      const id = await insert(from)
      expect(studio.snapshot().places.get(id)).toEqual({ page: 0, y: from })
      type("More. ")
      await settled()
      expect(studio.snapshot().places.get(id)).toEqual({ page: 0, y: from })
      FakePreview.last.typeset()
      await settled()
      expect(studio.snapshot().places.get(id)).toEqual({ page: 0, y: from + "More. ".length })
    })
    it("has a place for both marks of a replacement", async () => {
      const four = at("Four")
      await select(four.from, four.to)
      studio.suggest(four, "Vier")
      await settled()
      expect(placed()).toEqual([...new Set(studio.snapshot().suggestions.map((s) => s.id))].sort())
      expect(placed()).not.toEqual([])
    })
    it("has no place on a line without a result, or away from the cursor", async () => {
      await select(5)
      await insert(5)
      expect(placed()).toEqual([])
      FakePreview.last.typeset()
      await settled()
      await select(at("two").from)
      const known = placed()
      await insert(at("six").from)
      expect(placed()).toEqual(known)
    })
    it("has no place in a view that leaves it out", async () => {
      studio.setView("original")
      const { from } = at("Four")
      await select(from)
      await insert(from)
      expect(placed()).toEqual([])
    })
  })

  it("does not change the file behind a closed source when the page is clicked", () => {
    studio.open(main)
    FakePreview.last.events.jumpToSource!("lib.typ", 3)
    expect(studio.snapshot().fileId).toBe(main)
    studio.reveal({ ...at("two"), fileId: lib, fileRev: studio.snapshot().files.find((f) => f.id === lib)!.rev, from: 0, to: 2 })
    expect(studio.snapshot().fileId).toBe(lib)
  })
  it("adds up quick changes of the preferences", () => {
    const size = studio.snapshot().prefs.editorFontSize
    studio.configure((now) => ({ editorFontSize: now.editorFontSize + 1 }))
    studio.configure((now) => ({ editorFontSize: now.editorFontSize - 1 }))
    expect(studio.configure(() => ({ theme: "dark" }))).toMatchObject({ editorFontSize: size, theme: "dark" })
  })
  it("gives the text as the paper shows it", async () => {
    studio.suggest(at("Four"), "Vier")
    await settled()
    studio.setView("applied")
    expect(studio.shown("/main.typ")).toBe(text.replace("Four", "Vier"))
    expect(studio.shown("gone.typ")).toBeUndefined()
  })

  it("skips no-op re-open when the file is already open in the editor", () => {
    const fakeEditor = {
      current: undefined as string | undefined,
      open: vi.fn((file: { id: string }) => {
        fakeEditor.current = file.id
      }),
      setCursors: vi.fn(),
      setProblems: vi.fn(),
      setCommentAnchors: vi.fn(),
      destroy: vi.fn(),
    }
    studio["editor"] = fakeEditor as never
    studio.open(main)
    expect(fakeEditor.open).toHaveBeenCalledTimes(1)
    studio.open(main)
    expect(fakeEditor.open).toHaveBeenCalledTimes(1)
    studio.open(lib)
    expect(fakeEditor.open).toHaveBeenCalledTimes(2)
  })

  it("resolves a collaborator's current cursor range and passes select when revealing another file", () => {
    const rev = studio.snapshot().files.find((f) => f.id === lib)!.rev
    studio["session"].presence.place = vi.fn(() => ({ file: lib, offset: 5 }))
    expect(studio.personPlace("peer-2")).toEqual({
      fileId: lib,
      range: { fileId: lib, fileRev: rev, from: 5, to: 5 },
    })

    const fakeEditor = {
      current: main as string | undefined,
      open: vi.fn((file: { id: string }) => {
        fakeEditor.current = file.id
      }),
      highlight: vi.fn(),
      reveal: vi.fn(),
      setCursors: vi.fn(),
      setProblems: vi.fn(),
      setCommentAnchors: vi.fn(),
      destroy: vi.fn(),
    }
    studio["editor"] = fakeEditor as never
    studio["fileId"] = main
    const target = studio.personPlace("peer-2")!.range!
    studio.reveal(target)
    expect(fakeEditor.open).toHaveBeenCalledWith(expect.objectContaining({ id: lib }), { from: 5, to: 5 })
    expect(fakeEditor.reveal).toHaveBeenCalledWith(5, 5)
  })
})
