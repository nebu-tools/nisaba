/**
 * The workspace: one project open for writing or reading.
 *
 * The sync client, the file index, the editor, the preview and presence are
 * imperative modules. This component makes them, turns their events into
 * signals, and lays out the shell: top bar, rail, side panel, editor,
 * preview and status line. Every action is a command (commands.ts), so the
 * palette and the keyboard reach all of them.
 *
 * The editor and the preview start from this device's copy as soon as
 * IndexedDB answers. Neither waits for the server, and typing waits for
 * neither the server nor the compiler.
 */
import { For, Match, Show, Switch, createEffect, createMemo, createSignal, on, onCleanup, onMount, untrack, type JSX } from "solid-js"
import { Editor } from "../editor/editor"
import { cmToLoroOffset } from "../editor/binding"
import type { CitationOption } from "../editor/citations"
import { Presence, type Person } from "../editor/presence"
import type { Problem } from "../preview/messages"
import { Preview } from "../preview/preview"
import { SyncClient, browserHost, type SyncStatus } from "../sync/client"
import { DeviceLog } from "../sync/device-log"
import { FileIndex, type ProjectFile } from "../sync/files"
import {
  applyImportDecisions,
  deleteReference,
  extractBibEntriesFallback,
  listReferences,
  rawReferences,
  updateReference,
  type BibEntry,
  type ImportDecision,
  type ImportPreview,
} from "../sync/references"
import {
  acceptAllSuggestions,
  acceptSuggestion,
  allSuggestions,
  createThread,
  editMessage,
  listThreads,
  rejectAllSuggestions,
  rejectSuggestion,
  replyThread,
  setThreadResolved,
  toProjectedOffset,
  type SuggestionSpan,
} from "../sync/review"
import { describe, type BannerAction } from "../sync/status"
import { ApiFailure, call, localDate } from "./api"
import type { Project, Role, User, View } from "./api.gen"
import { keyLabel, matches, type Command } from "./commands"
import { FileTree } from "./FileTree"
import { HistoryPanel } from "./HistoryPanel"
import { Members, roleLabel } from "./Members"
import { Palette, ShortcutSheet, type PaletteEntry } from "./Palette"
import { NameDialog } from "./Projects"
import { ReferencesPanel } from "./ReferencesPanel"
import { ReviewPanel, type DraftComment } from "./ReviewPanel"
import { follow, navigate, noteFile } from "./router"
import { headings } from "./search"
import { refreshSession, serverUnreachable } from "./session"
import { OutlinePanel, SearchPanel } from "./SidePanels"
import { shownTheme, toggleTheme } from "./theme"
import { Confirm, Dialog, Icon, Menu, download } from "./ui"

type Side = "files" | "outline" | "search" | "references" | "review" | "history"
type Pane = "side" | "source" | "preview"
type Open = "palette" | "files" | "shortcuts" | "members" | "rename" | "delete" | "leave" | "import-archive"

const canDirectEdit = (role: Role | undefined): boolean => role === "owner" || role === "editor"
const canSyncWrite = (role: Role | undefined): boolean => role === "owner" || role === "editor" || role === "commenter"

const VIEW_LABELS: Record<View, string> = {
  written: "As written",
  applied: "With suggestions applied",
  original: "Original",
}

/** A problem with the file it points into, when that file is in the project. */
interface Located extends Problem {
  file?: ProjectFile
  line?: number
}

export function Workspace(props: { project: string; user: User; file: string | undefined }): JSX.Element {
  const opened = performance.now()
  // Until the role is known the client reads only; the role comes from the server or from this device.
  const sync = new SyncClient(browserHost(props.user.id, props.project), "read")
  const index = new FileIndex(sync.doc)

  const [status, setStatus] = createSignal<SyncStatus>(sync.status())
  const [now, setNow] = createSignal(Date.now())
  const [project, setProject] = createSignal<Project>()
  const [missing, setMissing] = createSignal<string>()
  const [loaded, setLoaded] = createSignal(false)
  const [files, setFiles] = createSignal<ProjectFile[]>([])
  const [textsChanged, setTextsChanged] = createSignal(0)
  const [threadsChanged, setThreadsChanged] = createSignal(0)
  const [referencesChanged, setReferencesChanged] = createSignal(0)
  const [current, setCurrent] = createSignal<string>()
  const [suggesting, setSuggesting] = createSignal(false)
  const [reviewView, setReviewView] = createSignal<View>("written")
  const [activeThread, setActiveThread] = createSignal<string>()
  const [draftComment, setDraftComment] = createSignal<DraftComment>()
  const [memberNames, setMemberNames] = createSignal<Record<string, string>>({ [props.user.id]: props.user.name })
  const [problems, setProblems] = createSignal<Problem[]>()
  const [previewError, setPreviewError] = createSignal<string>()
  const [loadingBytes, setLoadingBytes] = createSignal(0)
  const [pageCount, setPageCount] = createSignal<number>()
  const [people, setPeople] = createSignal<Person[]>([])
  const [cursor, setCursor] = createSignal({ line: 1, column: 1, selected: 0 })
  const [side, setSide] = createSignal<Side | undefined>("files")
  const [pane, setPane] = createSignal<Pane>("preview")
  const [showPreview, setShowPreview] = createSignal(true)
  const [showProblems, setShowProblems] = createSignal(true)
  const [open, setOpen] = createSignal<Open>()
  const [notice, setNotice] = createSignal<{ text: string; bad: boolean }>()
  // Below 720 px the workspace shows one pane at a time (style.css).
  const narrowQuery = matchMedia("(max-width: 719px)")
  const [narrow, setNarrow] = createSignal(narrowQuery.matches)
  const onNarrow = (): void => void setNarrow(narrowQuery.matches)
  narrowQuery.addEventListener("change", onNarrow)
  onCleanup(() => narrowQuery.removeEventListener("change", onNarrow))

  let editor: Editor | undefined
  let preview: Preview | undefined
  let presence: Presence | undefined
  let editorElement!: HTMLDivElement
  let previewElement!: HTMLDivElement
  let treeActions: { newFile: () => void; upload: () => void; focus: () => void } | undefined
  let searchActions: { focus: (query?: string) => void } | undefined
  let refActions: { focus: () => void; openImport: () => void } | undefined
  let historyActions: { focus: () => void; refresh: () => void } | undefined
  /** When the connection was last live, or the page opened. */
  let since = Date.now()
  let noticeTimer: ReturnType<typeof setTimeout> | undefined
  /** Set when the screen is left, so work that was waiting stops. */
  let gone = false
  const cleanups: (() => void)[] = []

  const role = (): Role | undefined => project()?.role
  // The client reads until the role is known. That is not yet a role that forbids editing, so the top bar
  // says what the connection does and not "Read-only".
  const shown = createMemo(() => describe(role() || status().demoted ? status() : { ...status(), access: "write" }, now(), since))
  const ended = (): string | undefined => {
    const link = status().link
    return link.kind === "ended" ? link.why : undefined
  }
  /** The person may type (directly or as suggestions): their role allows it and the project can still take their text. */
  const writable = createMemo((): boolean => status().access === "write" && ended() !== "removed" && ended() !== "full" && ended() !== "replaced")
  /** The person may directly edit text, manage files, and accept/reject suggestions. */
  const canManage = createMemo((): boolean => writable() && canDirectEdit(role()))
  /** True when keystrokes produce tracked changes (`ins`/`del`) instead of direct edits. */
  const isSuggesting = createMemo((): boolean => writable() && (role() === "commenter" || suggesting()))
  const online = (): boolean => status().link.kind === "live"
  const currentFile = createMemo(() => files().find((f) => f.id === current()))
  const authorName = (id: string): string => memberNames()[id] ?? (id === props.user.id ? props.user.name : id)
  const suggestions = createMemo(() => {
    textsChanged()
    return allSuggestions(files())
  })
  const threads = createMemo(() => {
    textsChanged()
    threadsChanged()
    return listThreads(sync.doc, files())
  })
  const openReviewCount = createMemo(() => suggestions().length + threads().filter((t) => !t.resolved).length)
  const references = createMemo(() => {
    referencesChanged()
    return listReferences(sync.doc)
  })
  const bibCache = new Map<string, { rev: number; entries: BibEntry[] }>()
  const citationOptions = (): CitationOption[] => {
    const out: CitationOption[] = references().map((r) => ({
      key: r.citationKey,
      title: r.title,
      authors: r.authors,
      ...(r.year !== undefined ? { year: r.year } : {}),
      source: "library",
    }))
    for (const f of index.list()) {
      if (!f.text || !f.path.toLowerCase().endsWith(".bib")) continue
      const rev = index.rev(f.id)
      let cached = bibCache.get(f.id)
      if (!cached || cached.rev !== rev) {
        const text = index.read(f.id) ?? ""
        cached = { rev, entries: extractBibEntriesFallback(text) }
        bibCache.set(f.id, cached)
        const fileId = f.id
        void preview
          ?.extractBibEntries(text)
          .then((entries) => {
            if (index.rev(fileId) === rev) bibCache.set(fileId, { rev, entries })
          })
          .catch(() => {})
      }
      for (const e of cached.entries) {
        out.push({
          key: e.key,
          title: e.title,
          authors: e.authors,
          ...(e.year !== undefined ? { year: e.year } : {}),
          source: f.path,
        })
      }
    }
    return out
  }
  const say = (text: string, bad = false): void => {
    clearTimeout(noticeTimer)
    setNotice({ text, bad })
    noticeTimer = setTimeout(() => setNotice(undefined), bad ? 12_000 : 5_000)
  }

  // ---- The project and the person's role -------------------------------

  /** Asks the server for the project. The role decides whether this client sends its changes. */
  const loadProject = async (): Promise<Project | undefined> => {
    try {
      const answer = await call("project_get", { params: { project: props.project } })
      setProject(answer)
      setMissing(undefined)
      sync.setAccess(canSyncWrite(answer.role) ? "write" : "read")
      void sync.device?.noteOpened(answer.name, answer.role).catch(() => {})
      void call("members_list", { params: { project: props.project } })
        .then((list) => {
          const map: Record<string, string> = { [props.user.id]: props.user.name }
          for (const m of list) map[m.user_id] = m.name
          setMemberNames(map)
        })
        .catch(() => {})
      return answer
    } catch (error) {
      if (error instanceof ApiFailure && error.code === "not_found") setMissing(error.message)
      else if (!project()) {
        // The server did not answer: go on with what this device remembers of the project.
        const held = (await DeviceLog.held(props.user.id).catch(() => [])).find((h) => h.project === props.project)
        if (held && !project()) {
          setProject({ id: held.project, name: held.name, role: held.role, created_at: 0, updated_at: 0, epoch: held.epoch ?? "" })
          sync.setAccess(canSyncWrite(held.role) ? "write" : "read")
        }
      }
      return undefined
    }
  }

  // ---- Files -----------------------------------------------------------

  /** Shows a file. `quiet` is for the file the workspace picks itself: the pane on screen stays. */
  const openFile = (id: string, select?: { from: number; to: number }, quiet = false): void => {
    const file = index.get(id)
    if (!file) return
    setCurrent(id)
    noteFile(props.project, file.path)
    if (!quiet) setPane("source")
    if (file.text) {
      if (editor?.current === id && select) editor.reveal(select.from, select.to)
      else if (editor?.current !== id) editor?.open({ id, path: file.path, text: file.text }, select)
      else editor.focus()
      showProblemMarks()
      showRemoteCursors()
      showCommentAnchors()
    } else editor?.close()
    publishCursor()
  }

  /** Keeps the open file valid when files come and go, on this device or another. */
  const settleCurrent = (): void => {
    const list = index.list()
    if (current() && list.some((f) => f.id === current())) return
    const wanted = untrack(() => props.file)
    const first = (current() === undefined && wanted ? list.find((f) => f.path === wanted) : undefined) ?? list.find((f) => f.path === "main.typ") ?? list.find((f) => f.text) ?? list[0]
    if (first) openFile(first.id, undefined, true)
    else {
      setCurrent(undefined)
      editor?.close()
    }
  }

  // ---- Problems --------------------------------------------------------

  const located = createMemo<Located[]>(() => {
    textsChanged()
    return (problems() ?? []).map((p) => {
      const normalized = p.path === undefined ? undefined : p.path.replace(/^\/+/, "")
      const file = normalized === undefined ? undefined : files().find((f) => f.path === normalized && f.text)
      if (!file || p.start === undefined) return file ? { ...p, ...(normalized !== undefined ? { path: normalized } : {}), file } : p
      const text = index.read(file.id) ?? ""
      let line = 1
      for (let at = text.indexOf("\n"); at >= 0 && at < p.start; at = text.indexOf("\n", at + 1)) line++
      return { ...p, ...(normalized !== undefined ? { path: normalized } : {}), file, line }
    })
  })
  const errorCount = (): number => located().filter((p) => p.severity === "error").length
  const warningCount = (): number => located().length - errorCount()

  /** Underlines, in the editor, the problems that lie in the open file and in no other. */
  function showProblemMarks(): void {
    const id = editor?.current
    editor?.setProblems(
      untrack(located)
        .filter((p) => p.file?.id === id && p.start !== undefined)
        .map((p) => ({ from: p.start!, to: p.end ?? p.start!, severity: p.severity, message: p.message })),
    )
  }
  const goToProblem = (p: Located): void => {
    if (p.file) openFile(p.file.id, p.start === undefined ? undefined : { from: p.start, to: p.end ?? p.start })
  }
  /** The problem the last step went to. */
  let problemAt = -1
  const stepProblem = (step: 1 | -1): void => {
    const list = located().filter((p) => p.file)
    if (list.length === 0) return say("The document has no problems.")
    problemAt = (problemAt + step + list.length) % list.length
    goToProblem(list[problemAt]!)
  }

  // ---- Presence --------------------------------------------------------

  let cursorTimer: ReturnType<typeof setTimeout> | undefined
  let selection = { anchor: 0, head: 0 }
  function publishCursor(): void {
    clearTimeout(cursorTimer)
    cursorTimer = setTimeout(() => presence?.setLocal(current() ?? "", index.get(current() ?? "")?.text, selection.anchor, selection.head), 80)
  }
  function showRemoteCursors(): void {
    const id = editor?.current
    if (!id || !presence) return
    editor?.setCursors(presence.cursors(id, index.get(id)?.text?.length ?? 0))
  }
  function showCommentAnchors(): void {
    const id = editor?.current
    if (!id) return
    const active = untrack(activeThread)
    editor?.setCommentAnchors(
      untrack(threads)
        .filter((t) => t.fileId === id && !t.removed)
        .map((t) => ({ id: t.id, from: t.start, to: t.end, resolved: t.resolved, active: t.id === active })),
    )
  }

  // ---- Review actions --------------------------------------------------

  const startComment = (): void => {
    if (!writable()) return
    const file = currentFile()
    if (!file?.text) return say("Open a text file to add a comment.", true)
    const raw = file.text.toString()
    const main = editor?.view?.state.selection.main
    const anchor = main ? cmToLoroOffset(raw, main.anchor) : selection.anchor
    const head = main ? cmToLoroOffset(raw, main.head) : selection.head
    const from = Math.min(anchor, head)
    const to = Math.max(anchor, head)
    setDraftComment({
      fileId: file.id,
      filePath: file.path,
      from,
      to,
      quote: raw.slice(from, to),
    })
    showSide("review")
  }
  const submitNewThread = (body: string): void => {
    const d = draftComment()
    if (!d) return
    const file = index.get(d.fileId)
    if (!file?.text) return
    const id = createThread(sync.doc, d.fileId, file.text, d.from, d.to, props.user.id, body)
    setDraftComment(undefined)
    setActiveThread(id)
    setThreadsChanged((n) => n + 1)
  }
  const onAcceptSuggestion = (span: SuggestionSpan): void => {
    if (!canManage()) return
    const file = index.get(span.fileId)
    if (!file?.text) return
    acceptSuggestion(sync.doc, file.text, span)
  }
  const onRejectSuggestion = (span: SuggestionSpan): void => {
    if (!canManage()) return
    const file = index.get(span.fileId)
    if (!file?.text) return
    rejectSuggestion(sync.doc, file.text, span)
  }
  const onAcceptAll = (): void => {
    if (!canManage()) return
    const n = acceptAllSuggestions(sync.doc, files())
    if (n > 0) say(`Accepted ${n} ${n === 1 ? "suggestion" : "suggestions"}.`)
  }
  const onRejectAll = (): void => {
    if (!canManage()) return
    const n = rejectAllSuggestions(sync.doc, files())
    if (n > 0) say(`Rejected ${n} ${n === 1 ? "suggestion" : "suggestions"}.`)
  }

  // ---- The PDF ---------------------------------------------------------

  /**
   * Downloads the PDF. The server makes it when it holds everything this
   * device holds. Otherwise the compiler in this browser makes it from the
   * text on this device, so the file never lacks a change the person sees.
   */
  const downloadPdf = async (): Promise<void> => {
    const name = `${(project()?.name ?? "document").replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim() || "document"}.pdf`
    const st = status()
    try {
      if (st.link.kind === "live" && st.changes === "saved") {
        say("Making the PDF…")
        download(
          name,
          await call("export", { params: { project: props.project }, query: { today: localDate(), view: reviewView() } }),
          "application/pdf",
        )
      } else {
        if (!preview) throw new Error("The preview is not ready yet.")
        say("Making the PDF in this browser…")
        download(name, await preview.pdf(), "application/pdf")
      }
      say("PDF downloaded.")
    } catch (error) {
      if (error instanceof ApiFailure && error.code === "compile_failed") {
        setShowProblems(true)
        say("The document has errors, so there is no PDF. The problems are listed under the preview.", true)
      } else say(`No PDF: ${error instanceof Error ? error.message : String(error)}`, true)
    }
  }

  /** Saves the open file's text as this device holds it. */
  const downloadCopy = (): void => {
    const file = currentFile()
    if (!file?.text) return say("Open a text file to download your copy of it.", true)
    download(file.path.split("/").pop()!, index.read(file.id) ?? "", "text/plain")
  }

  /** Saves all local text files so unsent changes are preserved before clearing cache after 4409. */
  const downloadUnsentChanges = (): void => {
    const textFiles = files().filter((f) => f.text)
    if (textFiles.length === 0) return say("No text files to download.", true)
    const base = (project()?.name ?? "project").replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim() || "project"
    if (textFiles.length === 1) {
      const only = textFiles[0]!
      download(only.path.split("/").pop()!, index.read(only.id) ?? "", "text/plain")
      return
    }
    const bundle = textFiles.map((f) => `===== ${f.path} =====\n${index.read(f.id) ?? ""}`).join("\n\n")
    download(`${base}-unsent.txt`, bundle, "text/plain")
  }

  /** Clears this project's local IndexedDB cache and reloads to pick up a replaced document. */
  const clearAndReload = async (): Promise<void> => {
    sync.stop()
    try {
      if (sync.device) {
        await sync.device.forget()
      } else {
        const log = await DeviceLog.open(props.user.id, props.project)
        try {
          await log.forget()
        } finally {
          log.close()
        }
      }
    } catch {
      // Ignore IndexedDB errors when clearing local cache.
    }
    location.reload()
  }

  /** Downloads the project as a `.zip` archive (with or without edit history). */
  const downloadArchive = async (includeHistory: boolean): Promise<void> => {
    const base = (project()?.name ?? "project").replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim() || "project"
    const name = `${base}${includeHistory ? "" : "-no-history"}.zip`
    try {
      say("Preparing the archive…")
      const blob = await call("project_archive", { params: { project: props.project }, query: { history: includeHistory } })
      download(name, blob, "application/zip")
      say("Archive downloaded.")
    } catch (error) {
      say(`No archive: ${error instanceof Error ? error.message : String(error)}`, true)
    }
  }

  // ---- Commands --------------------------------------------------------

  const focusEditor = (): void => {
    setPane("source")
    editor?.focus()
  }
  const jumpToPreview = async (): Promise<void> => {
    const file = currentFile()
    if (!file?.text) return say("Open a text file to jump to the preview.", true)
    if (!preview) return say("The preview is not ready yet.", true)
    const raw = file.text.toString()
    const main = editor?.view?.state.selection.main
    const originalOffset = main ? cmToLoroOffset(raw, main.head) : selection.head
    let projectedOffset = originalOffset
    if (reviewView() !== "written") {
      const proj = index.project(file.id, reviewView())
      if (proj) projectedOffset = toProjectedOffset(proj, originalOffset)
    }
    setShowPreview(true)
    setPane("preview")
    const found = await preview.jumpToSource(file.path, projectedOffset)
    if (found) previewElement.focus({ preventScroll: true })
    else say("No matching place in the preview for this position.")
  }
  const showSide = (which: Side, then?: () => void): void => {
    setSide(which)
    setPane("side")
    queueMicrotask(() => then?.())
  }
  const commands: Command[] = [
    { id: "palette", title: "Open the command palette", group: "Go to", keys: "Mod+K", run: () => setOpen("palette") },
    { id: "go-file", title: "Go to a file", group: "Go to", keys: "Mod+P", run: () => setOpen("files") },
    { id: "files", title: "Show the files", group: "Go to", keys: "Mod+Shift+E", run: () => showSide("files", () => treeActions?.focus()) },
    { id: "outline", title: "Show the outline", group: "Go to", keys: "Mod+Shift+O", run: () => showSide("outline", () => document.querySelector<HTMLElement>(".outline button")?.focus()) },
    { id: "search", title: "Search in the project", group: "Go to", keys: "Mod+Shift+F", run: () => showSide("search", () => searchActions?.focus(editorSelection())) },
    { id: "references", title: "Show references", group: "Go to", keys: "Mod+Shift+B", run: () => showSide("references", () => refActions?.focus()) },
    { id: "review", title: "Show review (suggestions and comments)", group: "Go to", keys: "Mod+Shift+R", run: () => showSide("review") },
    { id: "history", title: "History (checkpoints and versions)", group: "Go to", keys: "Mod+Shift+H", run: () => showSide("history", () => historyActions?.focus()) },
    { id: "editor", title: "Go to the editor", group: "Go to", keys: "Alt+Shift+E", run: focusEditor },
    { id: "jump-preview", title: "Jump to preview", group: "Go to", keys: "Alt+Shift+J", run: () => void jumpToPreview() },
    { id: "next-problem", title: "Go to the next problem", group: "Go to", keys: "F8", run: () => stepProblem(1) },
    { id: "previous-problem", title: "Go to the previous problem", group: "Go to", keys: "Shift+F8", run: () => stepProblem(-1) },
    { id: "goto-line", title: "Go to a line", group: "Go to", run: () => (setPane("source"), editor?.run("goto-line")) },
    { id: "projects", title: "Back to the project list", group: "Go to", run: () => navigate("/") },

    { id: "toggle-side", title: "Show or hide the side panel", group: "View", keys: "Mod+B", run: () => setSide(side() ? undefined : "files") },
    { id: "toggle-preview", title: "Show or hide the preview", group: "View", keys: "Alt+Shift+P", run: () => (setShowPreview(!showPreview()), setPane(showPreview() ? "preview" : "source")) },
    { id: "toggle-problems", title: "Show or hide the problem list", group: "View", run: () => setShowProblems(!showProblems()) },
    { id: "view-written", title: "Preview view: As written", group: "View", run: () => setReviewView("written") },
    { id: "view-applied", title: "Preview view: With suggestions applied", group: "View", run: () => setReviewView("applied") },
    { id: "view-original", title: "Preview view: Original", group: "View", run: () => setReviewView("original") },
    { id: "theme", title: "Switch between the light and the dark theme", group: "View", run: toggleTheme },

    { id: "find", title: "Find and replace in the file", group: "Edit", run: () => (setPane("source"), editor?.run("find")) },
    { id: "next-occurrence", title: "Add the next occurrence to the selection", group: "Edit", run: () => (setPane("source"), editor?.run("next-occurrence")) },
    { id: "undo", title: "Undo", group: "Edit", available: writable, run: () => editor?.run("undo") },
    { id: "redo", title: "Redo", group: "Edit", available: writable, run: () => editor?.run("redo") },
    { id: "add-comment", title: "Add a comment", group: "Edit", keys: "Mod+Alt+M", available: writable, run: startComment },
    {
      id: "toggle-suggesting",
      title: "Switch between editing and suggesting mode",
      group: "Edit",
      keys: "Mod+Shift+M",
      available: canManage,
      run: () => setSuggesting(!suggesting()),
    },
    { id: "accept-all", title: "Accept all suggestions", group: "Edit", available: () => canManage() && suggestions().length > 0, run: onAcceptAll },
    { id: "reject-all", title: "Reject all suggestions", group: "Edit", available: () => canManage() && suggestions().length > 0, run: onRejectAll },
    { id: "new-file", title: "New file", group: "Edit", keys: "Alt+N", available: canManage, run: () => showSide("files", () => treeActions?.newFile()) },
    { id: "upload", title: "Upload files", group: "Edit", available: () => canManage() && online(), run: () => showSide("files", () => treeActions?.upload()) },
    { id: "import-references", title: "Import references", group: "Edit", available: canManage, run: () => showSide("references", () => refActions?.openImport()) },

    { id: "pdf", title: "Download the PDF", group: "Project", keys: "Mod+Shift+D", run: () => void downloadPdf() },
    { id: "download-archive", title: "Download archive (.zip)", group: "Project", available: online, run: () => void downloadArchive(true) },
    {
      id: "download-archive-no-history",
      title: "Download archive without history (.zip)",
      group: "Project",
      available: online,
      run: () => void downloadArchive(false),
    },
    {
      id: "import-archive",
      title: "Import archive into this project",
      group: "Project",
      available: () => role() === "owner" && online(),
      run: () => setOpen("import-archive"),
    },
    { id: "members", title: "Members and roles", group: "Project", available: () => !serverUnreachable(), run: () => setOpen("members") },
    { id: "rename", title: "Rename the project", group: "Project", available: () => role() === "owner" && online(), run: () => setOpen("rename") },
    { id: "leave", title: "Leave the project", group: "Project", available: online, run: () => setOpen("leave") },
    { id: "delete", title: "Delete the project", group: "Project", available: () => role() === "owner" && online(), run: () => setOpen("delete") },
    { id: "retry", title: "Connect to the server now", group: "Project", available: () => status().link.kind === "reconnecting", run: () => sync.retryNow() },
    { id: "save", title: "Save", group: "Project", keys: "Mod+S", run: () => say(`Nisaba saves by itself. Now: ${shown().line}`) },

    { id: "shortcuts", title: "Show the keyboard shortcuts", group: "Help", keys: "F1", run: () => setOpen("shortcuts") },
  ]
  const available = (): Command[] => commands.filter((c) => c.available?.() !== false)
  const editorSelection = (): string | undefined => {
    const view = editor?.view
    if (!view) return undefined
    const { from, to } = view.state.selection.main
    const text = view.state.sliceDoc(from, Math.min(to, from + 200))
    return text && !text.includes("\n") ? text : undefined
  }

  const paletteEntries = (): PaletteEntry[] => [
    ...available()
      .filter((c) => c.id !== "palette")
      .map((c): PaletteEntry => ({ kind: "command", title: c.title, ...(c.keys ? { detail: keyLabel(c.keys) } : {}), run: c.run })),
    ...files().map((f): PaletteEntry => ({ kind: "file", title: f.path, run: () => (openFile(f.id), focusEditor()) })),
    ...files()
      .filter((f) => f.text && f.path.endsWith(".typ"))
      .flatMap((f) =>
        headings(index.read(f.id) ?? "").map(
          (h): PaletteEntry => ({ kind: "heading", title: h.title, detail: `${f.path}:${h.line}`, run: () => openFile(f.id, { from: h.from, to: h.from }) }),
        ),
      ),
  ]

  const onKey = (event: KeyboardEvent): void => {
    if (event.defaultPrevented) return
    // A dialog owns the keyboard while it is open. The palette key still closes the palette.
    if (document.querySelector("dialog[open]")) {
      if ((open() === "palette" || open() === "files") && matches(event, "Mod+K")) {
        event.preventDefault()
        setOpen(undefined)
      }
      return
    }
    for (const command of commands) {
      if (!command.keys || !matches(event, command.keys) || command.available?.() === false) continue
      event.preventDefault()
      event.stopPropagation()
      command.run()
      return
    }
    // Escape in a side panel or the preview goes back to the text.
    if (event.key === "Escape" && !(event.target as HTMLElement).closest(".cm-editor, .menu")) focusEditor()
  }

  // ---- Start and stop --------------------------------------------------

  const beforeUnload = (event: BeforeUnloadEvent): void => {
    if (sync.unprotected) event.preventDefault()
  }
  const refreshRole = (): void => {
    if (document.visibilityState === "visible" && !ended()) void loadProject()
  }
  const comeOnline = (): void => sync.retryNow()
  const onPageHide = (): void => presence?.destroy()

  onMount(() => {
    window.addEventListener("beforeunload", beforeUnload)
    window.addEventListener("pagehide", onPageHide)
    window.addEventListener("keydown", onKey, true)
    window.addEventListener("online", comeOnline)
    document.addEventListener("visibilitychange", refreshRole)
    const tick = setInterval(() => setNow(Date.now()), 1000)
    // A role can change while the page is open; ask now and then.
    const roleTimer = setInterval(refreshRole, 60_000)
    let wasDemoted = false
    const unsubscribe = sync.subscribe((s) => {
      if (s.link.kind === "live") since = Date.now()
      setStatus(s)
      // The server took writing away: ask what the role is now.
      if (s.demoted && !wasDemoted) void loadProject()
      wasDemoted = s.demoted
    })
    onCleanup(() => {
      window.removeEventListener("beforeunload", beforeUnload)
      window.removeEventListener("pagehide", onPageHide)
      window.removeEventListener("keydown", onKey, true)
      window.removeEventListener("online", comeOnline)
      document.removeEventListener("visibilitychange", refreshRole)
      clearInterval(tick)
      clearInterval(roleTimer)
      clearTimeout(noticeTimer)
      clearTimeout(cursorTimer)
      unsubscribe()
      gone = true
      for (const cleanup of cleanups) cleanup()
      presence?.destroy()
      editor?.destroy()
      preview?.destroy()
      index.destroy()
      sync.stop()
    })

    void (async () => {
      const storedEpoch = await sync.prepare()
      if (gone) return
      if (storedEpoch) {
        await sync.start()
        void loadProject()
      } else {
        const initial = await loadProject()
        if (gone || missing()) return
        await sync.start(initial?.epoch)
      }
      await sync.loaded
      if (gone) return
      setLoaded(true)
      editor = new Editor(editorElement, sync.doc, {
        cursor: (line, column, selected, anchor, head) => {
          setCursor({ line, column, selected })
          selection = { anchor, head }
          publishCursor()
        },
        authorName,
        citations: citationOptions,
      })
      editor.setReadOnly(!writable())
      editor.setSuggesting(isSuggesting() ? props.user.id : undefined)
      preview = new Preview(
        previewElement,
        index,
        props.project,
        {
          problems: setProblems,
          failed: setPreviewError,
          loading: setLoadingBytes,
          pages: setPageCount,
          jumpToSource: (path, offset) => {
            const file = index.at(path)
            if (!file?.text) return
            openFile(file.id, { from: offset, to: offset })
            editor?.focus()
          },
        },
        opened,
        () => rawReferences(sync.doc),
      )
      preview.setView(reviewView())
      presence = new Presence(sync.doc, sync, props.user)
      const offPresence = presence.subscribe(() => {
        setPeople(presence!.people())
        showRemoteCursors()
      })
      const offIndex = index.subscribe((change) => {
        if (change.tree) {
          setFiles(index.list())
          settleCurrent()
        }
        if (change.texts.length > 0) setTextsChanged((n) => n + 1)
        if (change.threads) setThreadsChanged((n) => n + 1)
        if (change.references) setReferencesChanged((n) => n + 1)
        if (change.tree || change.texts.length > 0 || change.references) preview?.changed()
      })
      cleanups.push(offPresence, offIndex)
      setFiles(index.list())
      setThreadsChanged((n) => n + 1)
      setReferencesChanged((n) => n + 1)
      settleCurrent()
      // On a screen that shows the text, the keyboard starts in it.
      if (!narrow() && !document.querySelector("dialog[open]")) editor.focus()
      // The text is on screen first. Handing every file to the typesetter is a task of its own.
      setTimeout(() => !gone && preview?.changed(), 0)
    })()
  })

  createEffect(() => {
    // Read the signal first: the editor may not exist yet, and the effect must still follow the role.
    const readOnly = !writable()
    editor?.setReadOnly(readOnly)
  })
  createEffect(() => {
    const author = isSuggesting() ? props.user.id : undefined
    editor?.setSuggesting(author)
  })
  createEffect(() => {
    const view = reviewView()
    preview?.setView(view)
  })
  createEffect(on(located, showProblemMarks))
  createEffect(on([threads, activeThread], showCommentAnchors))
  createEffect(() => (document.title = project() ? `${project()!.name} · Nisaba` : "Nisaba"))
  onCleanup(() => (document.title = "Nisaba"))

  const bannerAction = (action: BannerAction): { label: string; run: () => void } =>
    ({
      retry: { label: "Try now", run: () => sync.retryNow() },
      reload: { label: "Reload", run: () => location.reload() },
      "reload-project": { label: "Reload project", run: () => void clearAndReload() },
      "clear-reload": { label: "Clear local cache and reload", run: () => void clearAndReload() },
      "sign-in": { label: "Sign in", run: () => void refreshSession() },
      projects: { label: "Back to projects", run: () => navigate("/") },
      download: { label: "Download my copy of this file", run: downloadCopy },
      "download-unsent": { label: "Download unsent changes", run: downloadUnsentChanges },
    })[action]

  const railButton = (which: Side, label: string, icon: Side, keys: string, badge?: () => number): JSX.Element => {
    const count = (): number => badge?.() ?? 0
    return (
      <button
        type="button"
        class="rail-button"
        aria-pressed={side() === which && (!narrow() || pane() === "side")}
        aria-label={count() > 0 ? `${label} ${count() > 99 ? "99+" : count()}` : label}
        title={`${label} (${keyLabel(keys)})`}
        onClick={() => {
          if (side() === which && pane() === "side" && !narrow()) setSide(undefined)
          else showSide(which)
        }}
      >
        <Icon name={icon} />
        <Show when={count() > 0}>
          <span class="rail-badge" aria-hidden="true">
            {count() > 99 ? "99+" : count()}
          </span>
        </Show>
      </button>
    )
  }

  return (
    <div class="shell" data-pane={pane()} classList={{ "no-side": !side(), "no-preview": !showPreview() }}>
      <header class="topbar">
        <h1 class="sr-only">{project()?.name ?? "Project"}</h1>
        <a class="back" href="/" onClick={follow} aria-label="Back to projects" title="Back to projects">
          <Icon name="back" />
          <span class="back-text">Projects</span>
        </a>
        <Menu
          label={`Project ${project()?.name ?? ""}`}
          title="Project actions"
          class="ghost project-name"
          items={[
            { label: "Members and roles", run: () => setOpen("members"), disabled: serverUnreachable() },
            { label: "Download archive (.zip)", run: () => void downloadArchive(true), disabled: !online() },
            { label: "Download archive without history (.zip)", run: () => void downloadArchive(false), disabled: !online() },
            ...(role() === "owner" ? [{ label: "Import archive…", run: () => void setOpen("import-archive"), disabled: !online() }] : []),
            ...(role() === "owner" ? [{ label: "Rename", run: () => void setOpen("rename"), disabled: !online() }] : []),
            { label: "Leave", run: () => void setOpen("leave"), disabled: !online() },
            ...(role() === "owner" ? [{ label: "Delete", danger: true, run: () => void setOpen("delete"), disabled: !online() }] : []),
          ]}
        >
          <span class="project-title">{project()?.name ?? "Project"}</span>
          <Icon name="chevron" class="down" />
        </Menu>
        <span class="open-path" title={currentFile()?.path}>
          {currentFile()?.path}
        </span>
        <span class="grow" />
        <span id="save-state" class="save-state" data-state={shown().state} data-tone={shown().tone} title={shown().line}>
          <span class="dot" aria-hidden="true" />
          <span class="save-line">{shown().line}</span>
        </span>
        <Show when={people().length > 0}>
          <ul class="people" aria-label="Also here">
            <For each={people()}>
              {(p) => (
                <li>
                  <button
                    type="button"
                    class={`person who-${p.color}`}
                    title={`${p.name}${files().find((f) => f.id === p.file) ? `, in ${files().find((f) => f.id === p.file)!.path}` : ""}`}
                    onClick={() => p.file && openFile(p.file)}
                  >
                    <span aria-hidden="true">{initials(p.name)}</span>
                    <span class="sr-only">{p.name}. Go to their file.</span>
                  </button>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <Show when={writable()}>
          <button
            type="button"
            class="quiet mode-switch"
            aria-pressed={isSuggesting()}
            disabled={!canManage()}
            title={
              canManage()
                ? `Switch between Editing and Suggesting (${keyLabel("Mod+Shift+M")})`
                : "Commenters always suggest changes"
            }
            onClick={() => setSuggesting(!suggesting())}
          >
            <Icon name="pencil" />
            <span>{isSuggesting() ? "Suggesting" : "Editing"}</span>
          </button>
        </Show>
        <select
          class="view-select"
          aria-label="Preview view"
          title="Preview and export view"
          value={reviewView()}
          onChange={(e) => setReviewView(e.currentTarget.value as View)}
        >
          <option value="written">{VIEW_LABELS.written}</option>
          <option value="applied">{VIEW_LABELS.applied}</option>
          <option value="original">{VIEW_LABELS.original}</option>
        </select>
        <button type="button" class="quiet share" disabled={serverUnreachable()} onClick={() => setOpen("members")}>
          <Icon name="people" /> <span class="wide-only">Share</span>
        </button>
        <button type="button" class="quiet" title={`Download the PDF (${keyLabel("Mod+Shift+D")})`} onClick={() => void downloadPdf()}>
          <Icon name="download" /> PDF
        </button>
        <button type="button" class="ghost square" aria-label="Command palette" title={`Command palette (${keyLabel("Mod+K")})`} onClick={() => setOpen("palette")}>
          <Icon name="command" />
        </button>
      </header>

      <Show when={shown().banner}>
        {(banner) => (
          <p id="sync-banner" class="strip" data-state={shown().state} classList={{ bad: shown().tone === "bad", warn: shown().tone === "warn" }} role={banner().urgent ? "alert" : "status"}>
            <span>{banner().text}</span>
            <For each={banner().actions}>
              {(action) => (
                <button type="button" class="quiet" onClick={bannerAction(action).run}>
                  {bannerAction(action).label}
                </button>
              )}
            </For>
          </p>
        )}
      </Show>

      <nav class="rail" aria-label="Panels">
        {railButton("files", "Files", "files", "Mod+Shift+E")}
        {railButton("outline", "Outline", "outline", "Mod+Shift+O")}
        {railButton("search", "Search in project", "search", "Mod+Shift+F")}
        {railButton("references", "References", "references", "Mod+Shift+B")}
        {railButton("review", "Review", "review", "Mod+Shift+R", openReviewCount)}
        {railButton("history", "History", "history", "Mod+Shift+H")}
        <button type="button" class="rail-button narrow-only" aria-pressed={pane() === "source"} aria-label="Source" title="Source" onClick={() => setPane("source")}>
          <Icon name="source" />
        </button>
        <button type="button" class="rail-button narrow-only" aria-pressed={pane() === "preview"} aria-label="Preview" title="Preview" onClick={() => (setShowPreview(true), setPane("preview"))}>
          <Icon name="preview" />
        </button>
        <span class="grow" />
        <button type="button" class="rail-button" aria-label="Keyboard shortcuts" title="Keyboard shortcuts (F1)" onClick={() => setOpen("shortcuts")}>
          <Icon name="keyboard" />
        </button>
        <button type="button" class="rail-button" aria-label={shownTheme() === "dark" ? "Use the light theme" : "Use the dark theme"} title="Switch theme" onClick={toggleTheme}>
          <Icon name={shownTheme() === "dark" ? "sun" : "moon"} />
        </button>
      </nav>

      <main class="work">
      <div class="side">
        <Show when={loaded()}>
          <Switch>
            <Match when={side() === "files"}>
              <FileTree doc={sync.doc} project={props.project} files={files()} current={current()} canWrite={canManage()} online={online()} open={(id) => openFile(id)} actions={(a) => (treeActions = a)} />
            </Match>
            <Match when={side() === "outline"}>
              <OutlinePanel text={() => (textsChanged(), currentFile()?.text ? index.read(currentFile()!.id) : undefined)} path={() => currentFile()?.path} go={(h) => current() && openFile(current()!, { from: h.from, to: h.from })} />
            </Match>
            <Match when={side() === "search"}>
              <SearchPanel doc={sync.doc} index={index} textsChanged={textsChanged} canWrite={canManage()} open={openFile} actions={(a) => (searchActions = a)} />
            </Match>
            <Match when={side() === "references"}>
              <ReferencesPanel
                references={references}
                canManage={canManage()}
                canInsert={writable() && Boolean(currentFile()?.text)}
                onPreviewImport={async (bytes, format) => {
                  if (!preview) throw new Error("The compiler is not ready yet.")
                  return preview.importReferences(bytes, format, rawReferences(sync.doc))
                }}
                onCommitImport={(prev: ImportPreview, decisions: ImportDecision[]) => {
                  const res = applyImportDecisions(sync.doc, prev.items, decisions)
                  setReferencesChanged((n) => n + 1)
                  preview?.changed()
                  const parts: string[] = []
                  if (res.added > 0) parts.push(`added ${res.added}`)
                  if (res.replaced > 0) parts.push(`replaced ${res.replaced}`)
                  if (res.skipped > 0) parts.push(`skipped ${res.skipped}`)
                  if (parts.length > 0) say(`References: ${parts.join(", ")}.`)
                }}
                onUpdate={(id, cslJson) => {
                  updateReference(sync.doc, id, cslJson)
                  setReferencesChanged((n) => n + 1)
                  preview?.changed()
                  say("Reference saved.")
                }}
                onDelete={(id) => {
                  deleteReference(sync.doc, id)
                  setReferencesChanged((n) => n + 1)
                  preview?.changed()
                  say("Reference deleted.")
                }}
                onInsertCitation={(key) => {
                  if (editor?.insertText(`@${key}`)) say(`Inserted @${key}.`)
                  else say("Open a text file to insert a citation.", true)
                }}
                onInsertBibliography={() => {
                  if (editor?.insertText('#bibliography("references.yml")\n')) say('Inserted #bibliography("references.yml").')
                  else say("Open a text file to insert a bibliography.", true)
                }}
                onCopyCitation={(key) => {
                  void navigator.clipboard?.writeText(`@${key}`).then(
                    () => say(`Copied @${key}.`),
                    () => say(`@${key}`),
                  )
                }}
                actions={(a) => (refActions = a)}
              />
            </Match>
            <Match when={side() === "review"}>
              <ReviewPanel
                suggestions={suggestions}
                threads={threads}
                me={props.user.id}
                canAccept={canManage()}
                canComment={writable()}
                activeThread={activeThread}
                draft={draftComment}
                authorName={authorName}
                open={openFile}
                onSelectThread={setActiveThread}
                onStartComment={startComment}
                onCancelDraft={() => setDraftComment(undefined)}
                onCreateThread={submitNewThread}
                onReply={(tid, body) => (replyThread(sync.doc, tid, props.user.id, body), setThreadsChanged((n) => n + 1))}
                onEditMessage={(tid, mid, body) => (editMessage(sync.doc, tid, mid, body), setThreadsChanged((n) => n + 1))}
                onSetResolved={(tid, resolved) => (setThreadResolved(sync.doc, tid, resolved), setThreadsChanged((n) => n + 1))}
                onAccept={onAcceptSuggestion}
                onReject={onRejectSuggestion}
                onAcceptAll={onAcceptAll}
                onRejectAll={onRejectAll}
              />
            </Match>
            <Match when={side() === "history"}>
              <HistoryPanel
                project={props.project}
                canManage={canManage()}
                online={online()}
                onSaved={(cp) => say(`Saved checkpoint “${cp.name ?? "Checkpoint"}”.`)}
                onRestored={(res) =>
                  say(
                    res.safety_checkpoint_id
                      ? `Restored “${res.restored.name ?? "checkpoint"}”. A safety checkpoint was saved in History so you can revert it.`
                      : `Restored “${res.restored.name ?? "checkpoint"}”.`,
                  )
                }
                actions={(a) => (historyActions = a)}
              />
            </Match>
          </Switch>
        </Show>
      </div>

      <section class="source" aria-label="Source">
        <Show when={missing()}>
          <div class="blank">
            <p>This project does not exist, or you are not a member of it.</p>
            <a href="/" onClick={follow}>
              Back to projects
            </a>
          </div>
        </Show>
        <Show when={!loaded() && !missing()}>
          <p class="empty pad" aria-busy="true">
            {status().link.kind === "connecting" ? "Opening the project…" : "This device holds no copy of this project, so it opens once the server can be reached."}
          </p>
        </Show>
        <Show when={loaded() && currentFile() && !currentFile()!.text}>
          <AssetView project={props.project} file={currentFile()!} />
        </Show>
        <Show when={loaded() && files().length > 0 && !currentFile()}>
          <p class="empty pad">Pick a file in the file panel.</p>
        </Show>
        <div class="editor-host" ref={(el) => (editorElement = el)} hidden={!currentFile()?.text} />
      </section>

      <section class="preview" aria-label="Preview">
        <div class="preview-scroll" ref={(el) => (previewElement = el)} tabindex="0" role="region" aria-label="Typeset pages">
          <Show when={previewError()}>
            {(message) => (
              <p class="preview-note" role="alert">
                {message()} It retries by itself.{" "}
                <button type="button" class="quiet" onClick={() => preview?.retry()}>
                  Retry now
                </button>
              </p>
            )}
          </Show>
          <Show when={loaded() && problems() === undefined && !previewError()}>
            <p class="preview-note" role="status">
              {loadingBytes() > 0 ? `Loading the typesetter… ${(loadingBytes() / (1 << 20)).toFixed(0)} MB` : "Preparing the preview…"}
            </p>
          </Show>
        </div>
        <Show when={showProblems() && located().length > 0}>
          <section class="problems" aria-label="Problems">
            <header class="panel-head">
              <h2>
                {errorCount() > 0 ? `${errorCount()} ${errorCount() === 1 ? "error" : "errors"}` : ""}
                {errorCount() > 0 && warningCount() > 0 ? ", " : ""}
                {warningCount() > 0 ? `${warningCount()} ${warningCount() === 1 ? "warning" : "warnings"}` : ""}
              </h2>
              <button type="button" class="ghost square" aria-label="Hide the problem list" onClick={() => setShowProblems(false)}>
                <Icon name="close" />
              </button>
            </header>
            <ul>
              <For each={located()}>
                {(p) => (
                  <li data-severity={p.severity}>
                    <Show when={p.file} fallback={<span class="problem">{p.path ? `${p.path}: ` : ""}{p.message}</span>}>
                      <button type="button" class="problem" onClick={() => goToProblem(p)}>
                        <span class="problem-where">
                          {p.file!.path}
                          {p.line !== undefined ? `:${p.line}` : ""}
                        </span>
                        <span class="problem-text">
                          <span class="sr-only">{p.severity === "error" ? "Error: " : "Warning: "}</span>
                          {p.message}
                        </span>
                      </button>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </section>
        </Show>
      </section>

      </main>

      <footer class="statusbar">
        <Show when={located().length > 0} fallback={<span>{problems() ? "No problems" : ""}</span>}>
          <button type="button" class="status-button" data-bad={errorCount() > 0} aria-expanded={showProblems()} onClick={() => setShowProblems(!showProblems())}>
            {errorCount()} {errorCount() === 1 ? "error" : "errors"}, {warningCount()} {warningCount() === 1 ? "warning" : "warnings"}
          </button>
        </Show>
        <Show when={notice()}>
          {(n) => (
            <span class="notice" classList={{ bad: n().bad }} role="status">
              {n().text}
            </span>
          )}
        </Show>
        <span class="grow" />
        <Show when={role()}>
          <span title="Your role in this project">{roleLabel(role()!)}</span>
        </Show>
        <Show when={pageCount() !== undefined}>
          <span>
            {pageCount()} {pageCount() === 1 ? "page" : "pages"}
          </span>
        </Show>
        <Show when={currentFile()?.text}>
          <span class="position">
            Line {cursor().line}, column {cursor().column}
            <Show when={cursor().selected > 0}> ({cursor().selected} selected)</Show>
          </span>
        </Show>
      </footer>

      <Switch>
        <Match when={open() === "palette"}>
          <Palette entries={paletteEntries} onClose={() => setOpen(undefined)} />
        </Match>
        <Match when={open() === "files"}>
          <Palette entries={paletteEntries} only="file" onClose={() => setOpen(undefined)} />
        </Match>
        <Match when={open() === "shortcuts"}>
          <ShortcutSheet commands={commands} onClose={() => setOpen(undefined)} />
        </Match>
        <Match when={open() === "members" && project()}>
          {(p) => <Members project={p()} me={props.user.id} onClose={() => (setOpen(undefined), void loadProject())} onLeft={() => navigate("/")} onChanged={() => void loadProject()} />}
        </Match>
        <Match when={open() === "rename" && project()}>
          {(p) => (
            <NameDialog
              title={`Rename ${p().name}`}
              action="Rename"
              initial={p().name}
              onClose={() => setOpen(undefined)}
              save={async (name) => {
                setProject(await call("project_update", { params: { project: props.project }, body: { name } }))
                void sync.device?.noteOpened(name, p().role).catch(() => {})
                setOpen(undefined)
              }}
            />
          )}
        </Match>
        <Match when={open() === "leave" && project()}>
          {(p) => (
            <Confirm
              title={`Leave ${p().name}?`}
              text="You will no longer see this project. An owner can add you again."
              action="Leave project"
              onClose={() => setOpen(undefined)}
              run={async () => {
                await call("member_remove", { params: { project: props.project, user: props.user.id } })
                navigate("/")
              }}
            />
          )}
        </Match>
        <Match when={open() === "delete" && project()}>
          {(p) => (
            <Confirm
              title={`Delete ${p().name}?`}
              text="This deletes the project's files and history for every member. It cannot be undone."
              action="Delete project"
              onClose={() => setOpen(undefined)}
              run={async () => {
                await call("project_delete", { params: { project: props.project } })
                navigate("/")
              }}
            />
          )}
        </Match>
        <Match when={open() === "import-archive" && project()}>
          {(p) => (
            <ReplaceArchiveDialog
              projectName={p().name}
              onClose={() => setOpen(undefined)}
              onReplace={async (file) => {
                await call("project_replace_import", { params: { project: props.project }, body: file })
                await clearAndReload()
              }}
            />
          )}
        </Match>
      </Switch>
    </div>
  )
}

function ReplaceArchiveDialog(props: { projectName: string; onClose: () => void; onReplace: (file: File) => Promise<void> }): JSX.Element {
  const [file, setFile] = createSignal<File>()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()

  const onSubmit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault()
    const picked = file()
    if (!picked) {
      setError("Choose a .zip archive first.")
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      await props.onReplace(picked)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }

  return (
    <Dialog title={`Import archive into ${props.projectName}`} onClose={props.onClose}>
      <p>
        Importing an archive replaces this project&apos;s document. A pre-import checkpoint is saved in History first, and open collaborators are disconnected so
        their local caches do not mix with the new document.
      </p>
      <form onSubmit={(e) => void onSubmit(e)} novalidate>
        <div class="field">
          <label for="replace-archive-file">Archive file (.zip)</label>
          <input
            id="replace-archive-file"
            type="file"
            accept=".zip,application/zip"
            disabled={busy()}
            onChange={(e) => {
              setFile(e.currentTarget.files?.[0])
              setError(undefined)
            }}
          />
        </div>
        <Show when={error()}>
          {(msg) => (
            <p class="form-error" role="alert">
              {msg()}
            </p>
          )}
        </Show>
        <div class="dialog-actions">
          <button type="button" class="quiet" disabled={busy()} onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" class="danger" disabled={busy() || !file()}>
            {busy() ? "Importing…" : "Replace project"}
          </button>
        </div>
      </form>
    </Dialog>
  )
}

function initials(name: string): string {
  const words = name.trim().split(/\s+/)
  return ((words[0]?.[0] ?? "?") + (words.length > 1 ? (words[words.length - 1]![0] ?? "") : "")).toUpperCase()
}

/** A file that is not text: an image is shown, a font notes that Typst can use it, anything else is offered as a download. */
function AssetView(props: { project: string; file: ProjectFile }): JSX.Element {
  const url = (): string => `/api/projects/${encodeURIComponent(props.project)}/assets/${props.file.hash ?? ""}`
  const isImage = (): boolean => /\.(png|jpe?g|gif|svg|webp)$/i.test(props.file.path)
  const isFont = (): boolean => /\.(ttf|otf|ttc|otc)$/i.test(props.file.path)
  return (
    <div class="asset">
      <Show
        when={isImage()}
        fallback={
          <p class="empty">
            {isFont()
              ? `${props.file.path} is a font file. Typst can use its faces in this project.`
              : `${props.file.path} is not a text file, so it has no source to show.`}
          </p>
        }
      >
        <img src={url()} alt={`The image ${props.file.path}`} />
      </Show>
      <a href={url()} download={props.file.path.split("/").pop()}>
        Download {props.file.path}
      </a>
    </div>
  )
}
