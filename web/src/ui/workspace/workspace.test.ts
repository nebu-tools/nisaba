import { Effect, Schema } from "effect"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { describe, expect, it, vi } from "vitest"
import type { Checkpoint, CheckpointDetail } from "../../api/api.gen"
import type { ReadingBlock } from "../../compiler/protocol"
import { exportName } from "../../workspace/export"
import { defaults } from "../../workspace/prefs"
import { SelectField } from "../shared/controls"
import { narrow } from "./CommandPalette"
import { commandOf, commands, keyLabel } from "./commands"
import { stripOf } from "./ConnectionStrip"
import { nextStep, zoomLabel } from "./DeskToolbar"
import { paperKeyOf } from "./deskWatch"
import { defaultChoices } from "./DiskReconcileModal"
import { ExportModal, exportNotes, startView } from "./ExportModal"
import { FileTree } from "./FileTree"
import { GitSyncModal, shortCommit } from "./GitSyncModal"
import { changesBetween, versionDays } from "./HistoryDrawer"
import { arrange, change, clamp, initialLayout, loadLayout, saveLayout, toggle } from "./layout"
import { decisionName, neighbour, notesOf, rangeOf, type EditNote, type Snapshot } from "./notes"
import { headingAt, outlined, type Heading } from "./Outline"
import { lineOf, problemSummary } from "./Problems"
import { passages, pieces, sections, settle, trimmed, type TextMark } from "./reading"
import { ReviewDesk } from "./ReviewDesk"
import { saveOf } from "./SaveState"
import { Shell } from "./Shell"
import { Divider } from "./SplitPane"
import { peopleOf, projectMenu, topBar } from "./TopBar"
import { after, clashes, foldersOf, freeName, keyOf, navigate, planUpload, rowsOf, typeahead } from "./tree"
import { identityOf } from "./Workspace"

vi.mock("../../loro", () => import("loro-crdt/nodejs"))

describe("keys", () => {
  const press = (key: string, code: string, ...held: string[]) => ({ key, code, shift: false, ctrl: false, alt: false, meta: false, ...Object.fromEntries(held.map((h) => [h, true])) })
  it("gives every combination to one command", () => {
    const keys = commands.flatMap((c) => c.keys ?? [])
    expect(new Set(keys).size).toBe(keys.length)
    expect(new Set(commands.map((c) => c.id)).size).toBe(commands.length)
  })
  it("matches the physical key under Alt+Shift, whatever character it makes", () => {
    expect(commandOf(press("Ç", "KeyC", "alt", "shift"), true)).toBe("comment")
    expect(commandOf(press("!", "Digit1", "alt", "shift"), false)).toBe("write")
  })
  it("follows the key cap for Ctrl, so other layouts work", () => {
    expect(commandOf(press("k", "KeyT", "ctrl"), false)).toBe("palette")
    expect(commandOf(press("t", "KeyK", "ctrl"), false)).toBeUndefined()
  })
  it("uses Cmd on a Mac and leaves Ctrl to the system there", () => {
    expect(commandOf(press("k", "KeyK", "meta"), true)).toBe("palette")
    expect(commandOf(press("k", "KeyK", "ctrl"), true)).toBeUndefined()
    expect([keyLabel("Mod+K", true), keyLabel("Mod+K", false)]).toEqual(["Cmd+K", "Ctrl+K"])
  })
  it("never takes AltGr", () => {
    for (const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZ")
      for (const held of [["ctrl", "alt"], ["ctrl", "alt", "shift"]]) expect(commandOf(press(c.toLowerCase(), "Key" + c, ...held), false)).toBeUndefined()
  })
})

describe("layout", () => {
  const write = initialLayout("editor"),
    review = initialLayout("commenter")
  it("starts writers in Write and readers in Review, without the source", () => {
    expect([write.preset, review.preset, initialLayout("viewer").preset]).toEqual(["write", "review", "review"])
    expect(arrange(review, 1440).source).toBe(false)
  })
  it("docks the files only where there is room", () => {
    expect([1440, 1100, 800].map((w) => arrange(write, w).files)).toEqual(["docked", "over", "over"])
  })
  it("keeps notes beside the pages until the source takes their room", () => {
    const open = change(review, { source: true })
    expect([arrange(review, 1000).notes, arrange(open, 1440).notes, arrange(open, 1000).notes]).toEqual(["lane", "lane", "over"])
    expect(arrange(change(write, { notes: true }), 1440).notes).toBe("over")
  })
  it("shows one pane on a phone", () => {
    const source = toggle(write, "source", 390)
    expect(arrange(source, 390)).toEqual({ files: "none", source: true, paper: false, notes: "none" })
    expect(toggle(source, "source", 390).single).toBe("paper")
    expect(toggle(write, "files", 390, false).single).toBe("paper")
  })
  it("remembers panes and survives nonsense in storage", () => {
    let kept = ""
    saveLayout(toggle(write, "files", 1440), { setItem: (_, v) => void (kept = v) })
    expect(loadLayout("editor", { getItem: () => kept }).panes.write.files).toBe(false)
    for (const bad of ["{", "7", '{"write":{"files":"yes"}}']) expect(loadLayout("editor", { getItem: () => bad })).toEqual(write)
  })
  it("never clamps below the least size", () => expect([clamp(5, 10, 20), clamp(50, 10, 5)]).toEqual([10, 10]))
})

describe("file tree", () => {
  const file = (path: string) => ({ id: path.toUpperCase(), path, text: true })
  const files = ["a/one.typ", "a/two.typ", "b/three.typ", "main.typ"].map(file)
  const rows = rowsOf(files, new Set())
  const keys = rows.map(keyOf)
  it("tells a screen reader the place of every row", () => {
    expect(rows.map((r) => [r.path, r.level, r.pos, r.size])).toEqual([
      ["a", 1, 1, 3],
      ["a/one.typ", 2, 1, 2],
      ["a/two.typ", 2, 2, 2],
      ["b", 1, 2, 3],
      ["b/three.typ", 2, 1, 1],
      ["main.typ", 1, 3, 3],
    ])
    expect(rowsOf(files, new Set(["a"])).map((r) => r.path)).toEqual(["a", "b", "b/three.typ", "main.typ"])
  })
  it("moves as the tree pattern says", () => {
    expect(navigate(rows, "a/", "ArrowLeft")).toEqual({ toggle: "a" })
    expect(navigate(rows, "A/TWO.TYP", "ArrowLeft")).toEqual({ to: "a/" })
    expect(navigate(rows, "a/", "ArrowRight")).toEqual({ to: "A/ONE.TYP" })
    expect(navigate(rows, keys.at(-1)!, "ArrowDown")).toBeUndefined()
    expect(navigate(rows, "a/", "End")).toEqual({ to: "MAIN.TYP" })
  })
  it("finds rows by their first letters and goes around", () => {
    expect(typeahead(rows, "a/", "t")).toBe("A/TWO.TYP")
    expect(typeahead(rows, "A/TWO.TYP", "tt")).toBe("B/THREE.TYP")
    expect(typeahead(rows, "B/THREE.TYP", "t")).toBe("A/TWO.TYP")
    expect(typeahead(rows, "a/", "zz")).toBeUndefined()
  })
  it("gives the focus to a row that stays", () => {
    expect(after(rows, "a/")).toBe("b/")
    expect(after(rows, "MAIN.TYP")).toBe("B/THREE.TYP")
    expect(after(rowsOf([file("x.typ")], new Set()), "X.TYP")).toBeUndefined()
  })
  it("numbers a second file before its ending", () => {
    expect(freeName("a/f.svg", new Set(["a/f.svg", "a/f 2.svg"]))).toBe("a/f 3.svg")
    expect(freeName("a.b/LICENSE", new Set(["a.b/LICENSE"]))).toBe("a.b/LICENSE 2")
    expect(freeName("a/.env", new Set(["a/.env"]))).toBe("a/.env 2")
  })
  it("plans an upload for each answer to a clash", () => {
    const incoming = ["one.typ", "new.typ"].map((path) => ({ path, file: new File([], path) }))
    const plan = (c: "replace" | "both" | "skip") => {
      const p = planUpload(incoming, files, "a", c)
      return [p.files.map((f) => f.path), p.replace]
    }
    expect(clashes(incoming, files, "a")).toEqual(["a/one.typ"])
    expect(plan("replace")).toEqual([["a/one.typ", "a/new.typ"], ["A/ONE.TYP"]])
    expect(plan("both")).toEqual([["a/one 2.typ", "a/new.typ"], []])
    expect(plan("skip")).toEqual([["a/new.typ"], []])
  })
  it("lists every folder on the way", () => expect(foldersOf(["a/b/c.typ", "d.typ"])).toEqual(["a", "a/b"]))
})

describe("text view", () => {
  const block = (o: object) => ({ id: "b1", kind: "paragraph", page: 0, segments: [], ...o }) as unknown as ReadingBlock
  const at = (text: string, start: number) => ({ text, path: "main.typ", start, end: start + text.length })
  const locate = (r: { start: number; end: number }) => ({ fileId: "f", fileRev: 1, from: r.start, to: r.end })
  const mark = (id: string, from: number, to: number): TextMark => ({ id, kind: "comment", fileId: "f", from, to })
  it("cuts text where marks begin, end and overlap", () => {
    const cut = pieces(block({ segments: [at("abcdefgh", 10)] }), [mark("x", 12, 16), mark("y", 14, 30)], locate)
    expect(cut.map((p) => [p.text, p.marks.map((m) => m.id).join()])).toEqual([["ab", ""], ["cd", "x"], ["ef", "x,y"], ["gh", "y"]])
  })
  it("marks a segment whole when its text is not its source", () => {
    const cite = { text: "[1]", path: "main.typ", start: 10, end: 30 }
    expect(pieces(block({ segments: [cite] }), [mark("x", 12, 13)], locate).map((p) => [p.text, p.marks.length])).toEqual([["[1]", 1]])
  })
  it("offers the block and each of its sentences", () => {
    const found = passages(block({ segments: [at("First one. ", 0), at("Second ", 11), { text: "[1]", path: "main.typ", start: 18, end: 40 }, at(".", 40)] }))
    expect(found.map((p) => [p.label, p.range.start, p.range.end])).toEqual([
      ["Whole paragraph", 0, 41],
      ["First one.", 0, 10],
      ["Second [1].", 11, 41],
    ])
  })
  it("offers nothing for generated text", () => expect(passages(block({ segments: [{ text: "Contents" }] }))).toEqual([]))
  describe("after an edit the paper does not show yet", () => {
    const cite = "@duane"
    const written = "= Title\n\nFirst one. When both maps agree, " + cite + " applies.\nLast words here.\n"
    const start = written.indexOf("First")
    const seg = (text: string) => at(text, written.indexOf(text))
    const paragraph = block({
      segments: [seg("First one. When both maps agree, "), { text: "[1]", path: "main.typ", start: written.indexOf(cite), end: written.indexOf(cite) + cite.length }, at(" applies. Last words here.", written.indexOf(" applies"))],
    })
    const [whole, , both] = passages(paragraph)
    const found = (source: string, p = both!) => {
      const now = settle(source, p)
      return source.slice(now.start, now.end)
    }
    it("leaves a passage that did not move", () => {
      expect(settle(written, both!)).toEqual(both!.range)
      expect(settle(written, whole!)).toEqual({ path: "main.typ", start, end: written.length - 1 })
    })
    it("follows a passage moved by an insertion or a deletion before it", () => {
      expect(found("New line of text.\n" + written)).toBe("When both maps agree, @duane applies.")
      expect(found(written.slice(5))).toBe("When both maps agree, @duane applies.")
      expect(found("ab" + written, whole)).toBe(written.slice(start, -1))
    })
    it("takes the nearest of equal passages", () => {
      const far = "When both maps agree, @other applies.\n" + "x".repeat(300) + "\n"
      expect(settle(far + written, { ...both!, range: { ...both!.range, start: both!.range.start + far.length - 3, end: both!.range.end + far.length - 3 }, verbatim: both!.verbatim.map((v) => ({ ...v, start: v.start + far.length - 3 })) }).start).toBe(both!.range.start + far.length)
    })
    it("covers a passage whose middle was edited, from its first words to its last", () => {
      const edited = "Hi. " + written.replace("When both maps agree, @duane", "When both maps agree, as in @duane")
      expect(found(edited)).toBe("When both maps agree, as in @duane applies.")
    })
    it("knows typeset quotes and spaces in the source", () => {
      const source = `It's "fine" with~us.`
      const [only] = passages(block({ segments: [at("It’s “fine” with\u00a0us.", 0)] }))
      expect(found("Oh, " + source, only)).toBe(source)
    })
    it("keeps the range of a passage it cannot find", () => {
      expect(settle("Something else entirely", both!)).toEqual(both!.range)
      expect(settle("x".repeat(5000) + written, both!)).toEqual(both!.range)
      expect(settle(written, { range: both!.range, verbatim: [] })).toEqual(both!.range)
    })
  })
  it("joins list items and says where pages begin", () => {
    const item = (id: string, page: number) => block({ id, kind: "item", page })
    expect(sections([block({}), item("i1", 0), item("i2", 0), item("i3", 1)]).map((s) => s.type)).toEqual(["page", "block", "list", "page", "list"])
  })
})

describe("a selection on the page", () => {
  const source = "Use damped Halley steps with fourth-order \tterms.\n"
  const cut = (from: number, to: number) => {
    const r = trimmed(source, { fileId: "f", from, to })
    return source.slice(r.from, r.to)
  }
  it("takes no spaces or tabs at its ends", () => {
    expect(cut(3, source.indexOf("terms"))).toBe("damped Halley steps with fourth-order")
    expect(cut(4, 10)).toBe("damped")
  })
  it("keeps a line break, and a range of only spaces", () => {
    expect(cut(source.indexOf("terms"), source.length)).toBe("terms.\n")
    expect(cut(3, 4)).toBe(" ")
  })
})

describe("notes", () => {
  const thread = (id: string, o: object = {}) => ({ id, fileId: "f", start: 5, end: 9, quote: "q", resolved: false, removed: false, messages: [{ id: id + "m", author: "u", time: 1, body: "" }], ...o })
  const part = (id: string, kind: string, text: string, from: number) => ({ id, kind, text, from, to: from + text.length, fileId: "f", author: "u", time: 2 })
  const snap = {
    files: [{ id: "f", rev: 7 }],
    threads: [thread("t1"), thread("t2"), thread("t3", { resolved: true }), thread("t4", { removed: true })],
    edits: [{ id: "e1", kind: "replace", parts: [part("d1", "del", "old", 20), part("i1", "ins", "new words", 23)] }],
    places: new Map([["t1", { page: 1, y: 5 }], ["i1", { page: 0, y: 90 }], ["d1", { page: 0, y: 80 }]]),
  } as unknown as Snapshot
  const notes = notesOf(snap)
  it("orders by place and sorts out the rest", () => {
    expect([notes.placed, notes.unplaced, notes.resolved, notes.removed].map((l) => l.map((n) => n.id))).toEqual([["e1", "t1"], ["t2"], ["t3"], ["t4"]])
    expect([notes.comments, notes.edits]).toEqual([3, 1])
  })
  it("finds the neighbour of a replacement by either mark", () => {
    expect(neighbour(notes.placed, "d1")?.id).toBe("t1")
    expect(neighbour(notes.placed, "e1", -1)).toBeUndefined()
    expect(neighbour(notes.placed, "gone")?.id).toBe("e1")
  })
  it("covers both parts of a replacement, and names a decision", () => {
    expect(rangeOf(notes.placed[0]!, snap)).toEqual({ fileId: "f", fileRev: 7, from: 20, to: 32 })
    expect(decisionName("Accept", notes.placed[0] as EditNote)).toBe("Accept replacement: new words")
  })
})

describe("saving", () => {
  type Status = Snapshot["status"]
  const status = (link: object, changes: string, demoted = false) => ({ access: "write", link, changes, demoted }) as unknown as Status
  const live = { kind: "live" },
    away = { kind: "reconnecting" },
    out = { kind: "ended", why: "signed-out", reason: "" }
  it("never says Saved unless it is", () => {
    const labels = [status(live, "saved"), status(live, "unsent"), status(away, "saved"), status(away, "unsent"), status(out, "unsent"), status(live, "unsent", true), status(live, "unknown")].map((s) => saveOf(s))
    expect(labels.map((s) => s.kind)).toEqual(["saved", "saving", "offline", "offline", "bad", "bad", "opening"])
    expect(labels.filter((s) => s.label === "Saved")).toHaveLength(1)
  })
  it("warns only when it matters, with a way out", () => {
    expect(stripOf(status(live, "saved"), false, false)).toBeUndefined()
    expect(stripOf(status(away, "unsent"), false, true)).toBeUndefined()
    expect(stripOf(status(away, "unsent"), true, true)).toMatchObject({ bad: false, action: "retry" })
    expect(stripOf(status(out, "unsent"), false, true)).toMatchObject({ bad: true, action: "sign-in", text: expect.stringContaining("not saved") })
  })
})

describe("paper", () => {
  it("steps the zoom from any size and stops at the ends", () => {
    expect([nextStep(130, 1), nextStep(130, -1), nextStep(100, 1), nextStep(300, 1), nextStep(50, -1)]).toEqual([150, 125, 125, 300, 50])
    const paper = { page: 0, count: 1, scale: 1.302, fitPage: 1 }
    expect(zoomLabel({ mode: "width", factor: 1 }, paper as never)).toBe("Fit width (130%)")
  })
  it("reads problems and headings", () => {
    expect([lineOf("a\nb\nc", 0), lineOf("a\nb\nc", 1), lineOf("a\nb\nc", 4)]).toEqual([1, 1, 3])
    const p = (severity: string) => ({ severity, message: "" }) as Snapshot["problems"][number]
    expect(problemSummary({ problems: [p("error"), p("warning"), p("warning")] })).toBe("1 error, 2 warnings")
    expect(problemSummary({ problems: [] })).toBe("No problems")
    const headings = [{ line: 3 }, { line: 9 }] as Heading[]
    expect([headingAt(headings, 2), headingAt(headings, 8)?.line, headingAt(headings, 9)?.line]).toEqual([undefined, 3, 9])
  })
})

describe("keys on the paper", () => {
  const press = (key: string, o: object = {}) => ({ key, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, defaultPrevented: false, ...o })
  /** Something in the desk, inside elements that match `around`. */
  const on = (...around: string[]) => ({ closest: (selector: string) => (selector.split(",").some((s) => around.includes(s)) ? {} : null) }) as unknown as Element
  it("work wherever the focus stands in the desk", () => expect(["+", "=", "-", "0", "g", "G", "j"].map((k) => paperKeyOf(press(k), on()))).toEqual(["in", "in", "out", "width", "page", "page", undefined]))
  it("leave text fields, notes, menus and dialogs alone", () => {
    for (const place of ["input", "textarea", "[contenteditable=true]", "[data-note-id]", "[role=menu]", "[role=listbox]", "[role=dialog]"]) expect(paperKeyOf(press("0"), on(place))).toBeUndefined()
  })
  it("leave combinations and used keys alone", () => {
    for (const o of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { isComposing: true }, { defaultPrevented: true }]) expect(paperKeyOf(press("0", o), on())).toBeUndefined()
  })
})

describe("outline", () => {
  const files = ["lib.typ", "main.typ", "refs.bib"].map((path) => ({ id: path, path })) as unknown as Snapshot["files"]
  const at = (fileId: string | undefined, open: boolean, entry = "main.typ") => outlined({ files, fileId, entry }, open)?.path
  it("shows the manuscript while no source is open", () => {
    expect([at(undefined, false), at(undefined, true), at("lib.typ", false)]).toEqual(["main.typ", "main.typ", "main.typ"])
  })
  it("follows the open file, and has nothing for one without headings", () => {
    expect([at("lib.typ", true), at("refs.bib", true), at(undefined, false, "gone.typ")]).toEqual(["lib.typ", undefined, undefined])
  })
})

describe("export", () => {
  const none = { comments: 0, edits: 0, unplaced: [], removed: [] }
  it("reviews the text as written, whatever is on screen", () => expect([startView("reviewed", "applied"), startView("pdf", "applied")]).toEqual(["written", "applied"]))
  it("says what happens to suggestions and lost comments", () => {
    expect(exportNotes("pdf", "written", none)).toEqual([])
    expect(exportNotes("pdf", "applied", { ...none, edits: 1 })).toEqual(["1 suggested edit is included as if accepted."])
    expect(exportNotes("reviewed", "written", { ...none, comments: 1, removed: [{}] as never })).toEqual(["1 comment has no place on a page. They are listed at the end."])
    expect(exportNotes("annotated", "written", none)[0]).toContain("no open comments")
  })
  it("names the file after the paper", () => {
    expect(exportName("My Papers", "01-jet/manuscript/main.typ", "reviewed")).toBe("01-jet-reviewed.pdf")
    expect(exportName("My Papers", "main.typ", "pdf")).toBe("my-papers.pdf")
    expect(exportName("My Papers", "01-jet/main.typ", "archive")).toBe("my-papers.zip")
  })
})

describe("history", () => {
  const now = new Date(2026, 4, 14, 15).getTime()
  const version = (id: string, minutes: number, kind = "auto", name: string | null = null) => ({ id, kind, name, created_at: now / 1000 - minutes * 60 }) as unknown as Checkpoint
  it("folds long runs of automatic versions, day by day", () => {
    const days = versionDays([version("a", 1), version("b", 2), version("c", 3), version("d", 4), version("n", 5, "manual", "Sent"), version("e", 6), version("y", 60 * 24)], now)
    expect(days.map((d) => [d.day, d.rows.map((r) => (r.type === "fold" ? r.versions.length : r.version.id))])).toEqual([
      ["Today", [4, "n", "e"]],
      ["Yesterday", ["y"]],
    ])
  })
  it("compares two versions file by file", () => {
    const detail = (files: object[]) => ({ files }) as unknown as CheckpointDetail
    const changes = changesBetween(detail([{ path: "a", text: "1" }, { path: "b", text: "x" }, { path: "p.png", hash: "h1" }]), detail([{ path: "a", text: "2" }, { path: "b", text: "x" }, { path: "p.png", hash: "h2" }, { path: "z", text: "" }]))
    expect(changes).toEqual([
      { path: "a", before: "1", after: "2", text: true },
      { path: "p.png", before: null, after: null, text: false },
      { path: "z", before: null, after: "", text: true },
    ])
  })
})

describe("people and disk", () => {
  it("shows a person with two windows once", () => expect(peopleOf({ people: [{ user: "a" }, { user: "b" }, { user: "a" }] as Snapshot["people"] })).toHaveLength(2))
  it("offers each role only what the server allows it", () => {
    const menu = (role: "owner" | "editor" | "viewer", guest = false) => projectMenu({ role, guest, disk: true, atDefault: false }).map((i) => i.value)
    expect(menu("owner")).toEqual(expect.arrayContaining(["make-default", "rename-project", "delete-project", "disk", "github"]))
    expect(menu("editor")).not.toContain("make-default")
    expect(menu("editor")).toContain("github")
    expect(menu("viewer")).toContain("github")
    expect(menu("viewer", true)).not.toEqual(expect.arrayContaining(["leave", "github"]))
  })
  it("shortens git commit hashes and models GitSyncModal states", () =>
    Effect.gen(function* () {
      expect([shortCommit("abcdef1234567890"), shortCommit(null)]).toEqual(["abcdef1", null])
      const s = yield* Story.make(GitSyncModal, {
        project: { id: "p1", name: "Paper", role: "owner", entrypoint: "main.typ" } as never,
      })
      // Initial load command is pending; resolve it with a connected status.
      expect(s.pending.length).toBe(1)
      s.resolve(s.pending[0]!.command as never, {
        _tag: "Loaded",
        status: {
          connected: true,
          repo_url: "https://github.com/owner/repo",
          branch: "main",
          has_token: true,
          token_unreadable: false,
          last_commit: "1234567890abcdef",
          last_synced_at: 1700000000,
          in_sync: true,
          changes: [],
        },
      } as never)
      expect(s.model.status?.connected).toBe(true)
      // Pull returning conflicts enters conflict resolution state with no default for modified_in_both.
      s.send({ _tag: "Pull" })
      expect(s.pending.length).toBe(1)
      s.resolve(s.pending[0]!.command as never, {
        _tag: "Pulled",
        result: {
          applied: 0,
          checkpoint_id: null,
          commit: "fedcba9876543210",
          conflicts: [
            { path: "main.typ", status: "modified_in_both", is_binary: false, nisaba_text: "A", disk_text: "B" },
            { path: "refs.bib", status: "modified_on_disk", is_binary: false, nisaba_text: "1", disk_text: "2" },
          ],
        },
      } as never)
      expect(s.model.conflicts).toHaveLength(2)
      expect(s.model.choices).toEqual({ "refs.bib": "use_disk" })
      s.send({ _tag: "Chose", path: "main.typ", action: "keep_nisaba" })
      expect(s.model.choices).toEqual({ "refs.bib": "use_disk", "main.typ": "keep_nisaba" })
    }).pipe(Effect.scoped, Effect.runPromise))
  it("asks an owner for the token again when the server's key changed", () =>
    Effect.gen(function* () {
      const connected = { connected: true, repo_url: "https://github.com/o/r", branch: "main", has_token: true, changes: [] }
      for (const role of ["owner", "editor"] as const) {
        const s = yield* HtmlScene.make(GitSyncModal, { project: { id: "p1", name: "Paper", role, entrypoint: "main.typ" } as never })
        s.resolve(s.pending[0]!.command as never, { _tag: "Loaded", status: { ...connected, token_unreadable: true } } as never)
        s.expect(HtmlLocator.role("button", { name: "Pull from GitHub" })).toBeDisabled()
        const save = HtmlLocator.role("button", { name: "Save token" })
        if (role === "editor") {
          s.expect(save).toBeAbsent()
          continue
        }
        s.expect(save).toExist()
        const field = HtmlLocator.label("GitHub personal access token")
        s.type(field, " ghp_new ").click(save)
        expect(s.pending[0]!.command).toMatchObject({ args: { project: "p1", token: "ghp_new" } })
        s.resolve(s.pending[0]!.command as never, { _tag: "SavedToken", status: { ...connected, token_unreadable: false } } as never)
        s.expect(field).toBeAbsent()
        s.expect(save).toBeAbsent()
        s.expect(HtmlLocator.role("button", { name: "Replace token" })).toExist()
        s.resolve(s.pending[0]!.command as never, Component.noop as never)
      }
    }).pipe(Effect.scoped, Effect.runPromise))
  it("offers Appearance to everyone", () => {
    for (const role of ["owner", "editor", "commenter", "viewer"] as const)
      for (const guest of [true, false]) expect(projectMenu({ role, guest, disk: false, atDefault: true })).toContainEqual({ value: "appearance", label: "Appearance" })
  })
  it("acts as the account in its own project and as the guest elsewhere", () => {
    const session = { user: { id: "u1", name: "Mara" }, guest: { id: "g1", name: "M.", project_id: "p1" } } as never
    expect(identityOf(session, "p1", [{ user_id: "u1" }])).toEqual({ me: { id: "u1", name: "Mara" }, guest: false })
    expect(identityOf(session, "p1", [])).toMatchObject({ guest: true, me: { name: "M." } })
    expect(identityOf(session, "p2", [])).toMatchObject({ guest: false })
  })
  it("decides nothing by itself where both sides changed, and deletes nothing", () => {
    expect(defaultChoices([{ path: "a", status: "modified_in_both" }, { path: "b", status: "deleted_on_disk" }, { path: "c", status: "added_on_disk" }])).toEqual({ b: "keep_nisaba", c: "use_disk" })
  })
  it("reads the first character of a search as its kind", () => {
    expect([narrow(">exp"), narrow("@ intro"), narrow(" main ")]).toEqual([{ kind: "command", text: "exp" }, { kind: "heading", text: "intro" }, { kind: undefined, text: "main" }])
  })
})

describe("dividers, file tree menu, review desk, and export modal", () => {
  const settlePending = (s: { readonly pending: ReadonlyArray<{ readonly command: unknown }>; resolve(target: any, msg: any): unknown }) => {
    while (s.pending.length > 0) s.resolve(s.pending[0]!.command, Component.noop)
  }

  it("supports horizontal divider dragging and keyboard arrows, and skips release emit on stationary clicks", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Divider, {
        orientation: "horizontal",
        name: "Resize files and outline",
        pane: "Outline",
        controls: "outline-pane",
        value: 240,
        min: 100,
        max: 500,
        normal: 240,
        total: 800,
        after: true,
      })
      const sep = HtmlLocator.role("separator")
      s.expect(sep).toHaveAttribute("aria-orientation", "horizontal")

      // Dragging up (smaller y) grows the pane below (`after: true`), releasing commits once.
      s.fire(sep, "pointerdown", { button: 0, x: 0, y: 400 })
      s.fire(sep, "pointermove", { x: 0, y: 340 })
      s.emitted({ _tag: "Resized", value: 300, done: false })
      s.fire(sep, "pointerup", {})
      s.emitted({ _tag: "Resized", value: 300, done: true })

      // Stationary click (pointerdown + pointerup without pointermove) emits nothing.
      s.fire(sep, "pointerdown", { button: 0, x: 0, y: 400 })
      s.fire(sep, "pointerup", {})

      // ArrowUp increases size when `after: true`.
      s.keydown(sep, "ArrowUp")
      s.emitted({ _tag: "Resized", value: 256, done: true })
    }).pipe(Effect.scoped, Effect.runPromise))

  it("opens row menu when clicking [data-more] without activating or collapsing the row", () =>
    Effect.gen(function* () {
      const snap = {
        files: [
          { id: "f1", path: "chapters/intro.typ", text: true, rev: 1 },
          { id: "f2", path: "main.typ", text: true, rev: 1 },
        ],
        fileId: "f2",
        entry: "main.typ",
        threads: [],
      } as unknown as Snapshot
      const studio = { editable: true } as never
      const s = yield* HtmlScene.make(FileTree, { studio, snap, entrypoint: "main.typ", owner: true, disk: false })
      // Click the `...` button on the `chapters` folder row; end-check verifies no Activate/OpenFile emitted.
      s.click(Locator.attr("data-more", "chapters/"))
      s.expect(Locator.attr("data-row", "chapters/")).toHaveAttribute("aria-expanded", "true")
      s.expect(Locator.attr("aria-label", "chapters")).toExist()
    }).pipe(Effect.scoped, Effect.runPromise))

  it("enables shown.edits (not shown.comments) when posting a suggested edit", () =>
    Effect.gen(function* () {
      vi.stubGlobal("CSS", { escape: (x: string) => x })
      try {
        const snap = {
          view: "written",
          prefs: structuredClone(defaults),
          files: [{ id: "f1", path: "main.typ", text: true, rev: 1 }],
          entry: "main.typ",
          threads: [],
          suggestions: [],
          edits: [],
          problems: [],
          places: new Map(),
          canUndoDecision: false,
        } as unknown as Snapshot
        const notes = { placed: [], unplaced: [], resolved: [], removed: [], comments: 0, edits: 0 } as never
        const studio = { editable: true, commentable: true, DeskMount: () => Effect.void } as never
        const s = yield* Story.make(ReviewDesk, {
          studio,
          snap,
          notes,
          names: {},
          me: "u1",
          label: "main.typ",
          side: "lane",
          notesWidth: 320,
          total: 1000,
          sourceOpen: true,
          follow: false,
          bare: false,
          problemsOpen: false,
          selected: null,
        })
        s.send({ _tag: "Shown", shown: { comments: false, edits: false, resolved: false } })
        s.send({ _tag: "Posted", id: null })
        expect(s.model.shown).toEqual({ comments: false, edits: true, resolved: false })
        settlePending(s)
        s.send({ _tag: "Posted", id: "t1" })
        expect(s.model.shown).toEqual({ comments: true, edits: true, resolved: false })
        settlePending(s)
      } finally {
        vi.unstubAllGlobals()
      }
    }).pipe(Effect.scoped, Effect.runPromise))

  it("gates export on errors only when exporting the same view that has errors", () =>
    Effect.gen(function* () {
      const snap = {
        view: "written",
        entry: "main.typ",
        prefs: structuredClone(defaults),
        problems: [{ severity: "error", message: "boom" }],
        status: { changes: "saved", link: { kind: "live" }, access: "write", demoted: false },
      } as unknown as Snapshot
      const notes = { placed: [], unplaced: [], resolved: [], removed: [], comments: 0, edits: 0 } as never
      const s = yield* HtmlScene.make(ExportModal, { snap, notes, project: "Paper", label: "main.typ", busy: false, error: null })
      const exportBtn = HtmlLocator.role("button", { name: "Export PDF" })
      s.expect(exportBtn).toBeDisabled(true)

      // Switching export view to "applied" unblocks export since problems belong to "written".
      s.childEmit(SelectField, "text-shown", { _tag: "Picked", value: "applied" })
      s.expect(exportBtn).toBeDisabled(false)
    }).pipe(Effect.scoped, Effect.runPromise))

  it("defers studio.configure during live divider drags and commits only on release", () =>
    Effect.gen(function* () {
      const configure = vi.fn()
      const studio = { follow: false, configure } as never
      const snap = {
        role: "owner",
        status: { link: { kind: "live" }, access: "write", demoted: false, changes: "saved", pendingSince: undefined },
        files: [{ id: "f1", path: "main.typ", text: true, rev: 1 }],
        entrypoints: ["main.typ"],
        entry: "main.typ",
        view: "written",
        fileId: "f1",
        activeId: undefined,
        threads: [],
        suggestions: [],
        edits: [],
        canUndoDecision: false,
        people: [],
        problems: [],
        places: new Map(),
        prefs: structuredClone(defaults),
        suggesting: false,
        canFormat: false,
      } as unknown as Snapshot
      const s = yield* Story.make(Shell, {
        visit: { project: { id: "p1", name: "Paper", role: "owner", entrypoint: "main.typ" } as never, names: {}, me: { id: "u1", name: "Me" }, entry: undefined, file: undefined },
        guest: true,
        route: { _tag: "Workspace", params: { id: "p1" }, search: {} } as never,
      })
      s.send({ _tag: "Told", told: { type: "opened", studio, snap } })
      // Live drag (`done: false`) updates local model without touching studio.configure.
      s.send({ _tag: "Width", pane: "source", value: 540, done: false })
      expect(s.model.liveSizes.source).toBe(540)
      expect(s.pending).toEqual([])
      expect(configure).not.toHaveBeenCalled()

      // Release (`done: true`) clears live override and queues studio.configure.
      s.send({ _tag: "Width", pane: "source", value: 540, done: true })
      expect(s.model.liveSizes.source).toBeNull()
      expect(s.pending.length).toBe(1)
      settlePending(s)

      // Same for horizontal outline divider height.
      s.send({ _tag: "OutlineHeight", value: 300, done: false })
      expect(s.model.liveSizes.outline).toBe(300)
      expect(s.pending).toEqual([])
      s.send({ _tag: "OutlineHeight", value: 300, done: true })
      expect(s.model.liveSizes.outline).toBeNull()
      expect(s.pending.length).toBe(1)
      settlePending(s)
    }).pipe(Effect.scoped, Effect.runPromise))

  it("renders clickable top-bar avatars and jumps to a collaborator's cursor", () =>
    Effect.gen(function* () {
      const range = { fileId: "f2", fileRev: 1, from: 12, to: 12 }
      const studio = {
        follow: false,
        reveal: vi.fn(),
        focusEditor: vi.fn(),
        open: vi.fn(),
        read: (id: string) => (id === "f2" ? "Line 1\nLine 2\nLine 3" : ""),
        personPlace: (peer: string) => (peer === "peer-ada" ? { fileId: "f2", range } : peer === "peer-ben" ? { fileId: "f2" } : undefined),
      } as never
      const snap = {
        role: "owner",
        status: { link: { kind: "live" }, access: "write", demoted: false, changes: "saved", pendingSince: undefined },
        files: [
          { id: "f1", path: "main.typ", text: true, rev: 1 },
          { id: "f2", path: "chapters/intro.typ", text: true, rev: 1 },
        ],
        entrypoints: ["main.typ"],
        entry: "main.typ",
        view: "written",
        fileId: "f1",
        activeId: undefined,
        threads: [],
        suggestions: [],
        edits: [],
        canUndoDecision: false,
        people: [
          { peer: "peer-ada", user: "u-ada", name: "Ada Lovelace", file: "f2", color: 1 },
          { peer: "peer-cara", user: "u-cara", name: "Cara", file: "", color: 2 },
        ],
        problems: [],
        places: new Map(),
        prefs: structuredClone(defaults),
        suggesting: false,
        canFormat: false,
      } as unknown as Snapshot

      // TopBar renders each collaborator avatar as a button and emits onPerson when clicked.
      const BarHost = Html.component({
        name: "BarHost",
        props: Schema.Struct({}),
        model: Schema.Struct({}),
        message: UiSchema.TaggedEnum({ Pick: { peer: Schema.String }, Ignore: {} }),
        events: UiSchema.TaggedEnum({ Picked: { peer: Schema.String } }),
      }).make({
        init: () => ({}),
        update: {
          Pick: ($, { peer }) => $.set({}).emit({ _tag: "Picked", peer }),
          Ignore: ($) => $.model,
        },
        view: (h) =>
          topBar(h, {
            studio,
            snap,
            project: { id: "p1", name: "Paper", role: "owner", entrypoint: "main.typ" } as never,
            guest: false,
            agent: false,
            preset: "write",
            size: "wide",
            path: "main.typ",
            send: () => ({ _tag: "Ignore" }),
            onPerson: (peer) => ({ _tag: "Pick", peer }),
            onLate: () => ({ _tag: "Ignore" }),
          }),
      })
      const bar = yield* HtmlScene.make(BarHost, {})
      const adaBtn = HtmlLocator.role("button", { name: "Go to Ada Lovelace's cursor, intro.typ" })
      const caraBtn = HtmlLocator.role("button", { name: "Cara, no file open" })
      bar.expect(adaBtn).toBeDisabled(false)
      bar.expect(caraBtn).toBeDisabled(true)
      bar.click(adaBtn)
      bar.emitted({ _tag: "Picked", peer: "peer-ada" })

      // Shell opens the source pane and reveals the collaborator's cursor (or falls back to OpenFile).
      const s = yield* Story.make(Shell, {
        visit: { project: { id: "p1", name: "Paper", role: "owner", entrypoint: "main.typ" } as never, names: {}, me: { id: "u1", name: "Me" }, entry: undefined, file: undefined },
        guest: true,
        route: { _tag: "Workspace", params: { id: "p1" }, search: {} } as never,
      })
      s.send({ _tag: "Told", told: { type: "opened", studio, snap } })
      s.send({ _tag: "Resized", width: 1280, height: 800 })
      s.send({ _tag: "Preset", preset: "review" })
      settlePending(s)

      const actNames = () => s.pending.map((p) => (p.command as { args?: { name?: string } }).args?.name)
      s.send({ _tag: "Person", peer: "peer-ada" })
      expect(s.model.editor).toBe(true)
      expect(arrange(s.model.layout, s.model.width).source).toBe(true)
      expect(actNames()).toContain("Reveal")
      settlePending(s)

      s.send({ _tag: "Person", peer: "peer-ben" })
      expect(actNames()).toContain("OpenFile")
      settlePending(s)
    }).pipe(Effect.scoped, Effect.runPromise))
})
