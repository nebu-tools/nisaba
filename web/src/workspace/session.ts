import { Effect } from "effect"
import type { Project, View } from "../api/api.gen"
import { call } from "../api/client"
import { ProjectSession, type Identity } from "../sync/session"
import { createTextFile, deleteFiles, entrypoints, moveFile, moveFolder, uploadFiles, validatePaths } from "../sync/files"
import { ChangeSet } from "@codemirror/state"
import { applySuggestedChangesToLoro, loroToCmOffset, minimalDiff, stripCrlf } from "../editor/binding"
import { toProjectedOffset, groupSuggestions, allSuggestions, createThread, editMessage, listThreads, replyThread, setThreadResolved } from "../sync/review"
import { Editor, type EditorCommand } from "../editor/editor"
import { editorMount } from "../editor/mount"
import { deskMount } from "../preview/mount"
import { ReviewDesk, type DeskEvent } from "../preview/desk"
import type { MarkRect } from "../preview/overlay"
import { Preview } from "../preview/preview"
import type { Problem, Query } from "../compiler/protocol"
import { Locations, type Location } from "./locations"
import { editPrefs, loadPrefs, savePrefs, type PrefsEdit } from "./prefs"
import { download, exportProject, type ExportOptions } from "./export"

export type StudioEvent =
  | DeskEvent
  | { type: "changed" }
  | { type: "cursor"; range: Location; line: number; column: number }
  | { type: "error"; message: string }
  | { type: "loading"; bytes: number }
  | { type: "pages"; count: number }
export class StudioSession {
  private session: ProjectSession
  private editor: Editor | undefined
  private editorNode: HTMLElement | undefined
  private desk: ReviewDesk | undefined
  private preview: Preview | undefined
  private listeners = new Set<(e: StudioEvent) => void>()
  private lifetime = new AbortController()
  private generation = 0
  private paint: MarkRect[] = []
  private linked: MarkRect[] = []
  /** The selection in the source that `linked` shows. */
  private linkedRange: Location | undefined
  private cursorFrame = 0
  private activeId: string | undefined
  private opening = false
  private fileId: string | undefined
  private cleanups: (() => void)[] = []
  private suggesting = false
  private entry: string
  private projection: View = "written"
  private prefs = loadPrefs()
  private locations: Locations
  private problems: Problem[] = []
  /** Display names by person id, for tooltips and exported comments. The UI fills it from the member list. */
  readonly names = new Map<string, string>()
  /** Whether the paper scrolls along with the cursor in the source. */
  follow = false
  constructor(
    readonly project: Project,
    readonly me: Identity,
  ) {
    this.project = { ...project }
    this.entry = project.entrypoint
    this.suggesting = project.role === "commenter"
    const s = (this.session = new ProjectSession(this.project, me))
    this.locations = new Locations(s.index, () => this.projection)
    this.cleanups.push(
      s.sync.subscribe(() => {
        queueMicrotask(() => {
          if (!this.lifetime.signal.aborted) {
            this.permissions()
            this.changed()
          }
        })
      }),
      s.presence.subscribe(() => {
        this.cursors()
        this.changed()
      }),
      s.index.subscribe((change) => {
        // Until the next layout answers, every note that is still open keeps its place.
        const ranges = this.ranges()
        const open = new Set(ranges.map((m) => m.id))
        this.paint = [...this.paint.filter((r) => open.has(r.id)), ...this.provisional(ranges)]
        if (change.tree || change.texts.length) {
          this.locations.clear()
          this.linked = []
          this.generation++
          if (this.fileId && !s.index.get(this.fileId)) {
            this.fileId = undefined
            this.editor?.close()
          }
          this.draw()
          this.preview?.changed()
        }
        this.refresh()
        this.changed()
      }),
    )
  }
  static scoped(project: Project, me: Identity) {
    return Effect.acquireRelease(
      Effect.sync(() => new StudioSession(project, me)),
      (s) => Effect.sync(() => s.destroy()),
    )
  }
  subscribe(listener: (event: StudioEvent) => void) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  private emit = (e: StudioEvent) => {
    for (const listener of this.listeners) listener(e)
  }
  private changed = () => this.emit({ type: "changed" })
  private failed = (e: unknown) => {
    if (/^(?:Error: )*(?:Cancelled|Stale layout)$/.test(String(e))) return
    if (!this.lifetime.signal.aborted) this.emit({ type: "error", message: String(e) })
  }
  get status() {
    return this.session.sync.status()
  }
  get unsent() {
    return this.session.unsent
  }
  get editable() {
    return this.status.access === "write" && !this.status.demoted && this.status.link.kind !== "ended" && ["owner", "editor"].includes(this.project.role)
  }
  get commentable() {
    return this.status.access === "write" && !this.status.demoted && this.status.link.kind !== "ended" && this.project.role !== "viewer"
  }
  private requireWrite(comment = false) {
    if (!(comment ? this.commentable : this.editable)) throw Error("Editing is paused.")
  }
  private permissions() {
    if (this.project.role === "commenter") this.suggesting = true
    this.editor?.setReadOnly(!this.commentable)
    this.editor?.setSuggesting(this.suggesting ? this.me.id : undefined)
  }
  snapshot() {
    const s = this.session,
      files = s.index.list()
    const suggestions = s.index.suggestions()
    return {
      role: this.project.role,
      status: this.status,
      files: files.map((f) => ({ id: f.id, path: f.path, text: f.text !== undefined, rev: s.index.rev(f.id) })),
      entrypoints: entrypoints(files),
      entry: this.entry,
      view: this.projection,
      fileId: this.fileId,
      activeId: this.activeId,
      threads: listThreads(s.sync.doc, files),
      suggestions,
      edits: groupSuggestions(suggestions),
      canUndoDecision: s.decisions.available,
      people: s.presence.people(),
      problems: this.problems,
      places: this.places(),
      prefs: this.prefs,
      suggesting: this.suggesting,
      canFormat: this.editor?.canFormat ?? false,
    }
  }
  retry() {
    this.session.sync.retryNow()
    this.preview?.retry()
  }
  recovery() {
    download(new Blob([this.session.sync.recoveryCopy().slice()]), "nisaba-recovery.loro")
  }
  read(id: string) {
    return this.session.index.read(id)
  }
  /** The text of a file as the paper shows it, with suggestions applied or left out. Reading blocks count in it. */
  shown(path: string) {
    const file = this.session.index.at(path.replace(/^\/+/, ""))
    return file && this.session.index.project(file.id, this.projection)?.text
  }
  /** Where each note is on the pages now: its page and height, for reading order and names. */
  private places() {
    const places = new Map<string, { page: number; y: number }>()
    for (const r of this.paint) {
      const old = places.get(r.id)
      if (!old || r.page < old.page || (r.page === old.page && r.y < old.y)) places.set(r.id, { page: r.page, y: r.y })
    }
    return places
  }
  /** What the page counter and the zoom control show. `scale` is the size on screen at factor 1, against 100%. */
  get paper() {
    const pages = [...this.surface.querySelectorAll<HTMLElement>(".page")]
    const scroll = this.surface.closest<HTMLElement>("[data-desk]")
    const size = this.preview?.size(0)
    const width = this.surface.clientWidth
    if (!scroll || !size || !width || !pages.length) return { page: 0, count: pages.length, scale: 1, fitPage: 1 }
    const line = scroll.getBoundingClientRect().top + scroll.clientHeight / 3
    const after = pages.findIndex((p) => p.getBoundingClientRect().bottom > line)
    return {
      page: after < 0 ? pages.length - 1 : after,
      count: pages.length,
      scale: width / ((size[0] * 4) / 3),
      fitPage: Math.min(1, (scroll.clientHeight - 48) / ((width * size[1]) / size[0])),
    }
  }
  focusEditor() {
    this.editor?.focus()
  }
  /** Scrolls the paper to a place in the source. */
  async locate(range: Location) {
    const file = this.session.index.get(range.fileId),
      text = this.session.index.project(range.fileId, this.projection)
    if (!file || !text || !this.preview) return false
    return this.preview.jumpToSource(file.path, toProjectedOffset(text, range.from))
  }
  open(id: string, select?: { from: number; to: number }) {
    if (this.fileId === id && this.editor?.current === id) return
    const f = this.session.index.get(id)
    if (!f?.text) return
    this.fileId = id
    this.editor?.open({ id, path: f.path, text: f.text }, select)
    this.cursors()
    this.decorate()
    this.changed()
  }
  /** Where another person in the project has their cursor now, when they have a file open. */
  personPlace(peer: string): { fileId: string; range?: Location } | undefined {
    const at = this.session.presence.place(peer, (id) => this.session.index.get(id)?.text?.length)
    if (!at) return undefined
    return at.offset === undefined
      ? { fileId: at.file }
      : { fileId: at.file, range: this.locations.range(at.file, at.offset, at.offset) }
  }
  setView(view: View) {
    this.projection = view
    this.locations.clear()
    this.paint = []
    this.linked = []
    this.generation++
    this.draw()
    this.preview?.setView(view)
    this.changed()
  }
  setEntry(path: string) {
    this.entry = path
    this.locations.clear()
    this.paint = []
    this.linked = []
    this.generation++
    this.draw()
    this.preview?.setEntry(path)
    this.changed()
  }
  makeDefault() {
    return call("project_update", { params: { project: this.project.id }, body: { entrypoint: this.entry } })
  }
  setSuggesting(value: boolean) {
    this.suggesting = this.project.role === "commenter" || value
    this.permissions()
    this.changed()
  }
  /** Changes the preferences and keeps them. Returns what holds now. */
  configure(edit: PrefsEdit) {
    const prefs = editPrefs(this.prefs, edit)
    const modeChanged = prefs.previewMode !== this.prefs.previewMode
    this.prefs = prefs
    savePrefs(prefs)
    this.editor?.configure(prefs)
    if (modeChanged) this.desk?.setMode(prefs.previewMode).catch(this.failed)
    this.changed()
    return prefs
  }
  run(command: EditorCommand) {
    this.editor?.run(command)
  }
  format() {
    return this.editor?.format() ?? Promise.resolve(false)
  }
  insert(text: string) {
    return this.editor?.insertText(text) ?? false
  }
  zoom(factor: number, y?: number) {
    this.desk?.setZoom(factor, y)
  }
  page(page: number) {
    this.preview?.showPage(page)
  }
  get anchor() {
    return this.desk?.anchor
  }
  outline(path: string) {
    return this.query({ type: "ide-outline", path })
  }
  private query = <Q extends Query>(q: Q, signal?: AbortSignal) => {
    return this.compiler().query(q, signal)
  }
  create(path: string, text = "") {
    this.requireWrite()
    validatePaths([...this.session.index.list().map((f) => f.path), path])
    return createTextFile(this.session.sync.doc, path, text)
  }
  move(id: string, path: string) {
    this.requireWrite()
    validatePaths(this.session.index.list().map((f) => (f.id === id ? path : f.path)))
    moveFile(this.session.sync.doc, id, path)
  }
  moveFolder(from: string, to: string) {
    this.requireWrite()
    validatePaths(this.session.index.list().map((f) => (f.path.startsWith(from + "/") ? to + f.path.slice(from.length) : f.path)))
    moveFolder(this.session.sync.doc, from, to)
  }
  remove(ids: string[]) {
    this.requireWrite()
    deleteFiles(this.session.sync.doc, ids)
  }
  upload(files: Iterable<File>, folder = "") {
    return uploadFiles(
      this.session.sync.doc,
      files,
      async (path, body) => {
        await Effect.runPromise(
          call("asset_upload", { params: { project: this.project.id }, query: { path }, body, signal: this.lifetime.signal }),
        )
      },
      folder,
      () => this.editable,
    )
  }
  comment(range: Location, body: string) {
    this.requireWrite(true)
    const text = this.session.index.get(range.fileId)?.text
    if (!text || !this.locations.valid(range) || range.from === range.to || !body.trim())
      throw Error("Select a current passage and enter a comment.")
    return createThread(this.session.sync.doc, range.fileId, text, range.from, range.to, this.me.id, body.trim())
  }
  /** Follows a passage while others type. Asks where it stands now; nothing once its file is gone. */
  hold(range: Location): () => Location | undefined {
    const { doc } = this.session.sync
    const text = this.session.index.get(range.fileId)?.text
    if (!text || !this.locations.valid(range)) return () => undefined
    const start = text.getCursor(range.from, 1) ?? text.getCursor(range.from, 0)
    const end = text.getCursor(range.to, -1) ?? text.getCursor(range.to, 0)
    return () => {
      const from = start && doc.getCursorPos(start)?.offset
      const to = end && doc.getCursorPos(end)?.offset
      if (from === undefined || to === undefined || !this.session.index.get(range.fileId)) return undefined
      return this.locations.range(range.fileId, from, to)
    }
  }
  reply(id: string, body: string) {
    this.requireWrite(true)
    if (body.trim()) return replyThread(this.session.sync.doc, id, this.me.id, body.trim())
  }
  edit(id: string, message: string, body: string) {
    this.requireWrite(true)
    const t = listThreads(this.session.sync.doc, this.session.index.list()).find((t) => t.id === id)
    if (!body.trim() || !t?.messages.some((m) => m.id === message && m.author === this.me.id)) return false
    return editMessage(this.session.sync.doc, id, message, body.trim())
  }
  resolve(id: string, resolved: boolean) {
    this.requireWrite(true)
    if (
      this.project.role === "commenter" &&
      listThreads(this.session.sync.doc, this.session.index.list()).find((t) => t.id === id)?.messages[0]?.author !== this.me.id
    )
      return false
    return setThreadResolved(this.session.sync.doc, id, resolved)
  }
  /** Suggests `replacement` for a passage: the old text is marked deleted and the new text inserted. */
  suggest(range: Location, replacement: string) {
    this.requireWrite(true)
    const text = this.session.index.get(range.fileId)?.text
    if (!text || !this.locations.valid(range)) throw Error("This passage has changed. Select it again.")
    const loro = text.toString()
    const change = minimalDiff(stripCrlf(loro.slice(range.from, range.to)), stripCrlf(replacement))
    if (!change) return false
    const start = loroToCmOffset(loro, range.from)
    const changes = ChangeSet.of({ from: start + change.from, to: start + change.to, insert: change.insert }, stripCrlf(loro).length)
    applySuggestedChangesToLoro(text, changes, this.me.id)
    this.session.sync.doc.commit({ origin: "comment" })
    return true
  }
  /** Takes back one's own suggestion, which a commenter may do too. */
  withdraw(id: string) {
    this.requireWrite(true)
    const files = this.session.index.list()
    if (allSuggestions(files).find((s) => s.id === id)?.author !== this.me.id) return 0
    return this.session.decisions.apply(files, "reject", id)
  }
  decide(action: "accept" | "reject", id?: string) {
    this.requireWrite()
    return this.session.decisions.apply(this.session.index.list(), action, id)
  }
  undoDecision() {
    this.requireWrite()
    return this.session.decisions.undo()
  }
  export(options: ExportOptions) {
    return exportProject(this.session, this.entry, this.projection, { name: (id) => this.names.get(id) ?? "Someone", ...options }, this.lifetime.signal)
  }
  original(range: Parameters<Locations["original"]>[0]) {
    return this.locations.original(range)
  }
  reveal(range: Location, id?: string) {
    if (!this.locations.valid(range)) return
    if (this.fileId !== range.fileId || this.editor?.current !== range.fileId) {
      this.opening = true
      try {
        this.open(range.fileId, { from: range.from, to: range.to })
      } finally {
        this.opening = false
      }
    }
    this.activeId = id
    this.locations.active = range
    this.editor?.highlight(range)
    this.editor?.reveal(range.from, range.to)
    this.moved(range)
    this.decorate()
    this.draw()
    this.changed()
  }
  /** The editor does not report a selection that was put there for the reader, so the place is said here. */
  private moved(range: Location) {
    const before = this.editor && this.session.index.get(range.fileId)?.text?.toString().slice(0, range.to)
    if (before === undefined) return
    const start = before.lastIndexOf("\n") + 1
    this.emit({ type: "cursor", line: before.split("\n").length, column: before.length - start + 1, range })
  }
  deactivate() {
    this.activeId = undefined
    this.locations.active = undefined
    this.editor?.highlight(undefined)
    this.decorate()
    this.draw()
    this.changed()
  }
  activate(id: string) {
    const mark = this.ranges().find((m) => m.id === id)
    if (mark) this.reveal(mark.range, id)
  }
  private ranges() {
    const s = this.session,
      files = s.index.list()
    return [
      ...listThreads(s.sync.doc, files)
        .filter((t) => !t.removed && !t.resolved)
        .map((t) => ({ id: t.id, kind: "comment" as const, range: this.locations.range(t.fileId, t.start, t.end) })),
      ...s.index.suggestions().map((t) => ({ id: t.id, kind: t.kind, range: this.locations.range(t.fileId, t.from, t.to) })),
    ]
  }
  /** A new edit at the cursor stands where the cursor is on the pages, until the next layout knows better. */
  private provisional(ranges: ReturnType<StudioSession["ranges"]>): MarkRect[] {
    const [at] = this.linked,
      cursor = this.linkedRange
    if (!at || !cursor) return []
    const known = new Set(this.paint.map((r) => r.id))
    const hidden = { written: undefined, applied: "del", original: "ins" }[this.projection]
    return ranges.flatMap(({ id, kind, range }) =>
      kind !== "comment" && kind !== hidden && !known.has(id) && range.fileId === cursor.fileId && range.from <= cursor.to && range.to >= cursor.from
        ? [{ ...at, id, kind }]
        : [],
    )
  }
  private cursors() {
    const id = this.fileId
    if (id) this.editor?.setCursors(this.session.presence.cursors(id, this.session.index.get(id)?.text?.length ?? 0))
  }
  private decorate() {
    const editor = this.editor
    if (!editor) return
    const path = this.session.index.get(this.fileId ?? "")?.path
    editor.setProblems(
      this.problems.flatMap((p) =>
        p.path === path && p.start !== undefined ? [{ from: p.start, to: p.end ?? p.start, severity: p.severity, message: p.message }] : [],
      ),
    )
    editor.setCommentAnchors(
      this.ranges()
        .filter((m) => m.kind === "comment" && m.range.fileId === this.fileId)
        .map((m) => ({ id: m.id, from: m.range.from, to: m.range.to, active: this.activeId === m.id, resolved: false })),
    )
  }
  private draw() {
    this.desk?.update([...this.paint, ...this.linked], this.activeId)
  }
  private refresh() {
    this.decorate()
    const preview = this.preview,
      seq = ++this.generation
    if (!preview || !preview.layout) return
    void Promise.all(
      this.ranges().map(async (m) => (await this.locations.rects(preview, m.range)).map((r) => ({ ...r, id: m.id, kind: m.kind }))),
    )
      .then((groups) => {
        if (seq === this.generation) {
          this.paint = groups.flat()
          this.draw()
          this.changed()
        }
      })
      .catch((e) => {
        if (seq === this.generation) this.failed(e)
      })
  }
  private cursor = (line: number, column: number, _selected: number, a: number, b: number) => {
    const file = this.fileId
    if (!file || this.opening) return
    const range = this.locations.range(file, a, b)
    this.session.presence.setLocal(file, this.session.index.get(file)?.text, a, b)
    this.emit({ type: "cursor", line, column, range })
    cancelAnimationFrame(this.cursorFrame)
    this.cursorFrame = requestAnimationFrame(() => {
      if (this.preview && this.locations.valid(range))
        void this.locations
          .focus(this.preview, range)
          .then((rects) => {
            if (rects) {
              this.linked = rects.map((r) => ({ ...r, id: "cursor", kind: "linked" }))
              this.linkedRange = range
              this.draw()
              const [at] = rects
              if (this.follow && at && !this.onScreen(at)) void this.locate(range)
            }
          })
          .catch(() => {})
    })
  }
  private onScreen(at: { page: number; y: number }) {
    const page = this.surface.querySelectorAll<HTMLElement>(".page")[at.page]?.getBoundingClientRect()
    const view = this.surface.closest("[data-desk]")?.getBoundingClientRect()
    const size = this.preview?.size(at.page)
    if (!page || !view || !size) return true
    const y = page.top + (at.y / size[1]) * page.height
    return y > view.top + 24 && y < view.bottom - 48
  }
  readonly EditorMount = editorMount<StudioEvent>((node, emit) => {
    const editor = (this.editor = new Editor(node, this.session.sync.doc, {
      cursor: this.cursor,
      ide: { query: this.query },
      authorName: (id) => this.names.get(id) ?? "Someone",
    }))
    const off = this.subscribe((e) => {
      if (e.type === "cursor") emit(e)
    })
    editor.configure(this.prefs)
    this.editorNode = node
    this.permissions()
    if (this.fileId) this.open(this.fileId)
    return {
      update: () => this.decorate(),
      destroy: () => {
        off()
        editor.destroy()
        if (this.editor === editor) this.editor = this.editorNode = undefined
      },
    }
  })
  readonly DeskMount = deskMount<StudioEvent>((nodes, emit) => {
    nodes.scroll.dataset.desk = ""
    nodes.paperLane.append(this.surface)
    const preview = this.compiler()
    const off = this.subscribe((e) => {
      if (e.type === "pages" || e.type === "loading") emit(e)
    })
    const desk = (this.desk = new ReviewDesk(nodes, preview, emit))
    if (preview.layout) {
      this.refresh()
      desk.setMode(this.prefs.previewMode).catch(this.failed)
    }
    return {
      update: () => this.draw(),
      destroy: () => {
        off()
        desk.destroy()
        if (this.desk === desk) {
          this.desk = undefined
          this.surface.remove()
        }
      },
    }
  })
  // A hidden pane detaches the surface, leaving the feed available to the IDE.
  private surface = document.createElement("div")
  private compiler() {
    if (this.preview) return this.preview
    const preview = (this.preview = new Preview(this.surface, this.session.index, this.project.id, {
      skipClick: (e) => this.desk?.skipClick(e) ?? false,
      loading: (bytes) => this.emit({ type: "loading", bytes }),
      failed: (m) => {
        if (m) this.failed(m)
      },
      problems: (problems) => {
        this.problems = problems
        this.decorate()
        this.changed()
      },
      pages: (count) => {
        this.emit({ type: "pages", count })
        this.refresh()
        if (this.prefs.previewMode === "text") this.desk?.setMode("text").catch(this.failed)
      },
      jumpToSource: (path, offset) => {
        const file = this.session.index.at(path)
        if (!file) return
        // With the source out of sight a click on the page only lets go of the note. It does not change files unseen.
        if (file.id === this.fileId || this.editorNode?.clientWidth) this.reveal(this.locations.range(file.id, offset, offset))
        else this.deactivate()
      },
    }))
    preview.setEntry(this.entry)
    preview.setView(this.projection)
    return preview
  }
  destroy() {
    cancelAnimationFrame(this.cursorFrame)
    this.lifetime.abort()
    this.generation++
    this.listeners.clear()
    for (const off of this.cleanups) off()
    this.editor?.destroy()
    this.desk?.destroy()
    this.preview?.destroy()
    this.surface.remove()
    this.session.destroy()
  }
}
