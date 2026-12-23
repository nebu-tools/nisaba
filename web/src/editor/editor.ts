/**
 * The source editor: one CodeMirror view that shows one file of the project
 * at a time. Opening another file makes a new view on the same element and
 * puts the cursor and the scroll position back where they were in that file.
 *
 * The editor knows nothing of the network or the compiler. It writes to the
 * Loro text (binding.ts) and is told what to show: whether it is read-only,
 * the problems of its file, and the cursors of other people.
 */
import { closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete"
import { defaultKeymap, indentWithTab } from "@codemirror/commands"
import { bracketMatching, indentOnInput } from "@codemirror/language"
import { gotoLine, highlightSelectionMatches, openSearchPanel, search, searchKeymap, selectNextOccurrence } from "@codemirror/search"
import { Compartment, EditorSelection, EditorState, StateEffect, StateField } from "@codemirror/state"
import {
  Decoration,
  EditorView,
  crosshairCursor,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  hoverTooltip,
  keymap,
  lineNumbers,
  placeholder,
  rectangularSelection,
  type DecorationSet,
} from "@codemirror/view"
import { UndoManager, type LoroDoc, type LoroText } from "loro-crdt"
import { metrics } from "../metrics"
import { TREE_ORIGIN } from "../sync/files"
import { listSuggestions, type SuggestionSpan } from "../sync/review"
import { minimalDiff, bind, cmToLoroOffset, loroToCmOffset, stripCrlf, type Binding } from "./binding"
import { intelligence, type Intelligence } from "./intelligence"
import { links, linked, reviewStyle } from "./decorations"
import { defaults, type Prefs } from "../workspace/prefs"
import { remoteCursors, showCursors, type RemoteCursor } from "./presence"
import { isTypst, typst } from "./typst"

/** A problem of the open file, as a range of its text. */
export interface Mark {
  from: number
  to: number
  severity: "error" | "warning"
  message: string
}

/** A comment anchor range in the open file (Loro UTF-16 offsets). */
export interface CommentAnchor {
  id: string
  from: number
  to: number
  resolved: boolean
  active: boolean
}

export interface EditorEvents {
  /** The selection moved: the head's line and column from 1, and how many characters are selected. */
  cursor(line: number, column: number, selected: number, anchor: number, head: number): void
  /** Resolves an account ID to a display name for suggestion hover tooltips. */
  authorName?: (id: string) => string
  ide?: Intelligence
}

export type EditorCommand = "find" | "next-occurrence" | "goto-line" | "undo" | "redo"

const setMarks = StateEffect.define<Mark[]>()
const setSuggestions = StateEffect.define<SuggestionSpan[]>()
const setCommentAnchors = StateEffect.define<CommentAnchor[]>()

const marks = StateField.define<{ list: Mark[]; set: DecorationSet }>({
  create: () => ({ list: [], set: Decoration.none }),
  update(value, tr) {
    for (const effect of tr.effects) {
      if (!effect.is(setMarks)) continue
      const length = tr.state.doc.length
      const list = effect.value.map((m) => {
        let from = Math.min(Math.max(0, m.from), length)
        let to = Math.min(Math.max(from, m.to), length)
        // An empty range would be invisible: mark one character, or the one before the end.
        if (to === from && to < length) to++
        else if (to === from) from = Math.max(0, from - 1)
        return { ...m, from, to }
      })
      const ranges = list
        .filter((m) => m.to > m.from)
        .map((m) => Decoration.mark({ class: `cm-problem cm-problem-${m.severity}` }).range(m.from, m.to))
      return { list, set: Decoration.set(ranges, true) }
    }
    if (!tr.docChanged) return value
    // Between two compiles the marks move with the text.
    return {
      list: value.list.map((m) => ({ ...m, from: tr.changes.mapPos(m.from, 1), to: tr.changes.mapPos(m.to, -1) })),
      set: value.set.map(tr.changes),
    }
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.set),
})

const suggestionsField = StateField.define<{ list: SuggestionSpan[]; set: DecorationSet }>({
  create: () => ({ list: [], set: Decoration.none }),
  update(value, tr) {
    for (const effect of tr.effects) {
      if (!effect.is(setSuggestions)) continue
      const length = tr.state.doc.length
      const list = effect.value
        .map((s) => ({
          ...s,
          from: Math.min(Math.max(0, s.from), length),
          to: Math.min(Math.max(0, s.to), length),
        }))
        .filter((s) => s.to > s.from)
      const ranges = list.map((s) =>
        Decoration.mark({
          class: s.kind === "ins" ? "cm-sug-ins" : "cm-sug-del",
          attributes: { "data-suggestion-id": s.id, "data-suggestion-kind": s.kind },
        }).range(s.from, s.to),
      )
      return { list, set: Decoration.set(ranges, true) }
    }
    if (!tr.docChanged) return value
    return {
      list: value.list.map((s) => ({ ...s, from: tr.changes.mapPos(s.from, 1), to: tr.changes.mapPos(s.to, -1) })),
      set: value.set.map(tr.changes),
    }
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.set),
})

const commentsField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (!effect.is(setCommentAnchors)) continue
      const length = tr.state.doc.length
      const ranges = effect.value
        .filter((c) => !c.resolved)
        .map((c) => {
          const from = Math.min(Math.max(0, c.from), length)
          const to = Math.min(Math.max(from, c.to), length)
          return { ...c, from, to }
        })
        .filter((c) => c.to > c.from)
        .map((c) =>
          Decoration.mark({
            class: c.active ? "cm-comment-anchor cm-comment-active" : "cm-comment-anchor",
            attributes: { "data-thread-id": c.id },
          }).range(c.from, c.to),
        )
      return Decoration.set(ranges, true)
    }
    return tr.docChanged ? value.map(tr.changes) : value
  },
  provide: (f) => EditorView.decorations.from(f),
})

function makeSuggestionTooltip(resolveAuthor: (id: string) => string) {
  return hoverTooltip((view, pos) => {
    const found = view.state.field(suggestionsField).list.filter((s) => s.from <= pos && pos <= s.to)
    if (found.length === 0) return null
    return {
      pos: Math.min(...found.map((s) => s.from)),
      end: Math.max(...found.map((s) => s.to)),
      create() {
        const dom = document.createElement("div")
        dom.className = "cm-problem-tip"
        for (const s of found) {
          const line = document.createElement("p")
          const verb = s.kind === "ins" ? "Suggested insertion" : "Suggested deletion"
          line.textContent = `${verb} by ${resolveAuthor(s.author)}`
          dom.append(line)
        }
        return { dom }
      },
    }
  })
}

const problemTooltip = hoverTooltip((view, pos) => {
  const found = view.state.field(marks).list.filter((m) => m.from <= pos && pos <= m.to)
  if (found.length === 0) return null
  return {
    pos: Math.min(...found.map((m) => m.from)),
    end: Math.max(...found.map((m) => m.to)),
    create() {
      const dom = document.createElement("div")
      dom.className = "cm-problem-tip"
      for (const m of found) {
        const line = document.createElement("p")
        line.textContent = `${m.severity === "error" ? "Error" : "Warning"}: ${m.message}`
        dom.append(line)
      }
      return { dom }
    },
  }
})

/** The editor's look. Colours come from the style sheet's variables, so both themes use one definition. */
const look = EditorView.theme({
  "&": { height: "100%", color: "var(--color-ink)", backgroundColor: "var(--color-surface)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-source)" },
  ".cm-content": { padding: "20px 0 40vh", caretColor: "var(--color-accent)" },
  ".cm-line": { padding: "0 16px 0 8px" },
  ".cm-gutters": { backgroundColor: "var(--color-surface)", color: "var(--color-ink-3)", border: "none" },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 8px 0 12px", minWidth: "3ch" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--color-sunken) 45%, transparent)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--color-sunken)", color: "var(--color-ink-2)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--color-accent)", borderLeftWidth: "2px" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground": {
    backgroundColor: "var(--color-selection)",
  },
  ".cm-selectionMatch": { backgroundColor: "color-mix(in srgb, var(--color-comment-soft) 55%, transparent)" },
  ".cm-searchMatch": { backgroundColor: "var(--color-comment-soft)", outline: "1px solid var(--color-comment-line)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "var(--color-active)" },
  "&.cm-focused .cm-matchingBracket": { backgroundColor: "var(--color-comment-soft)", outline: "none" },
  ".cm-placeholder": { color: "var(--color-ink-3)" },
  ".cm-panels": { backgroundColor: "var(--color-base)", color: "var(--color-ink)", borderColor: "var(--color-line)" },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--color-line)" },
  ".cm-panel.cm-search": { padding: "6px 10px", fontFamily: "var(--font-ui)", fontSize: "13px" },
  ".cm-panel.cm-search label": { color: "var(--color-ink-2)" },
  ".cm-textfield": {
    backgroundColor: "var(--color-raised)",
    color: "var(--color-ink)",
    border: "1px solid var(--color-line-strong)",
    borderRadius: "var(--radius-control)",
    padding: "2px 6px",
    fontFamily: "var(--font-source)",
  },
  ".cm-textfield:focus": { outline: "2px solid var(--color-accent)", outlineOffset: "1px" },
  ".cm-button": {
    backgroundImage: "none",
    backgroundColor: "var(--color-raised)",
    color: "var(--color-ink)",
    border: "1px solid var(--color-line-strong)",
    borderRadius: "var(--radius-control)",
    padding: "2px 8px",
    cursor: "pointer",
  },
  ".cm-button:hover": { backgroundColor: "var(--color-sunken)" },
  ".cm-button:active": { backgroundColor: "var(--color-accent-soft)" },
  ".cm-panel.cm-search [name=close]": { color: "var(--color-ink-2)", cursor: "pointer" },
  ".cm-panel.cm-search [name=close]:hover": { color: "var(--color-ink)" },
  ".cm-tooltip": {
    backgroundColor: "var(--color-raised)",
    color: "var(--color-ink)",
    border: "1px solid var(--color-line-strong)",
    borderRadius: "4px",
  },
  ".cm-tooltip-autocomplete > ul": { fontFamily: "var(--font-ui)", fontSize: "13px", maxHeight: "16rem" },
  ".cm-tooltip-autocomplete > ul > li": { padding: "4px 10px", display: "flex", gap: "8px", alignItems: "baseline" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--color-accent)", color: "var(--color-accent-ink)" },
  ".cm-tooltip-autocomplete .cm-completionLabel": { fontFamily: "var(--font-source)", fontSize: "12.5px" },
  ".cm-tooltip-autocomplete .cm-completionDetail": {
    color: "var(--color-ink-2)",
    fontStyle: "normal",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    maxWidth: "24rem",
  },
  ".cm-tooltip-autocomplete > ul > li[aria-selected] .cm-completionDetail": { color: "var(--color-accent-ink)", opacity: "0.9" },
  ".cm-problem-tip": { padding: "4px 8px", maxWidth: "36rem", fontFamily: "var(--font-ui)", fontSize: "13px" },
  ".cm-problem-tip p": { margin: "2px 0" },
})

export class Editor {
  view: EditorView | undefined
  private binding: Binding | undefined
  private file: string | undefined
  private filePath: string | undefined
  private text: LoroText | undefined
  private presentation = new Compartment()
  private prefs = defaults
  private revealing = false
  private settings() {
    const p = this.prefs
    return [
      p.editorLineNumbers ? lineNumbers() : [],
      p.editorWrap ? EditorView.lineWrapping : [],
      EditorState.tabSize.of(p.editorTabSize),
      EditorView.theme({
        "&": { fontSize: p.editorFontSize + "px", colorScheme: p.theme === "system" ? "light dark" : p.theme },
        ".cm-scroller": { lineHeight: String(p.editorLineHeight) },
      }),
    ]
  }
  configure(prefs: Prefs) {
    this.prefs = prefs
    this.view?.dispatch({ effects: this.presentation.reconfigure(this.settings()) })
  }
  highlight(range?: { from: number; to: number }) {
    const text = this.text?.toString() ?? ""
    this.view?.dispatch({
      effects: linked.of(range ? { from: loroToCmOffset(text, range.from), to: loroToCmOffset(text, range.to) } : undefined),
    })
  }
  get canFormat() {
    return !!(
      this.view &&
      this.text &&
      this.filePath &&
      isTypst(this.filePath) &&
      this.events.ide &&
      !this.readOnly &&
      !this.suggestingAuthor &&
      !listSuggestions(this.text, "", "").length
    )
  }
  async format() {
    const view = this.view,
      source = this.text?.toString()
    if (!view || source === undefined || !this.canFormat) return false
    const formatted = await this.events.ide!.query({ type: "ide-format", source })
    if (view !== this.view || source !== this.text?.toString() || !this.canFormat) return false
    const diff = minimalDiff(view.state.doc.toString(), stripCrlf(formatted))
    if (diff) view.dispatch({ changes: diff })
    return true
  }
  private readOnly = false
  private suggestingAuthor: string | undefined
  private readonly writable = new Compartment()
  /** Where the person was in each file: the selection and the scroll position. */
  private readonly places = new Map<string, { anchor: number; head: number; top: number }>()
  /** Per-file UndoManagers kept alive (paused when inactive) across file switches. */
  private readonly undoManagers = new Map<string, UndoManager>()

  constructor(
    private readonly parent: HTMLElement,
    private readonly doc: LoroDoc,
    private readonly events: EditorEvents,
  ) {}

  private remember(): void {
    if (!this.view || !this.file) return
    const { anchor, head } = this.view.state.selection.main
    this.places.set(this.file, { anchor, head, top: this.view.scrollDOM.scrollTop })
  }

  /** Shows a file. `select` puts the selection there; otherwise it returns to where the person was. */
  open(file: { id: string; path: string; text: LoroText }, select?: { from: number; to: number }): void {
    const hadFocus = this.view?.hasFocus ?? false
    this.remember()
    this.view?.destroy()
    const raw = file.text.toString()
    const content = stripCrlf(raw)
    const place = this.places.get(file.id)
    const clamp = (n: number): number => Math.min(Math.max(0, n), content.length)
    const selection = select
      ? EditorSelection.single(clamp(loroToCmOffset(raw, select.from)), clamp(loroToCmOffset(raw, select.to)))
      : EditorSelection.single(clamp(place?.anchor ?? 0), clamp(place?.head ?? 0))
    let undoManager = this.undoManagers.get(file.id)
    if (!undoManager) {
      undoManager = new UndoManager(this.doc, {
        mergeInterval: 600,
        maxUndoSteps: 500,
        excludeOriginPrefixes: [TREE_ORIGIN, "decision", "comment", "boundary"],
      })
      this.undoManagers.set(file.id, undoManager)
    }
    this.binding = bind(this.doc, file.text, {
      undoManager,
      suggesting: () => this.suggestingAuthor,
      onChange: () => this.refreshSuggestions(),
    })
    this.file = file.id
    this.filePath = file.path
    this.text = file.text
    const view = new EditorView({
      parent: this.parent,
      state: EditorState.create({
        doc: content,
        selection,
        extensions: [
          EditorState.lineSeparator.of("\n"),
          this.binding.extension,
          this.presentation.of(this.settings()),
          links,
          reviewStyle,
          highlightActiveLine(),
          highlightActiveLineGutter(),
          drawSelection(),
          dropCursor(),
          EditorState.allowMultipleSelections.of(true),
          rectangularSelection(),
          crosshairCursor(),
          indentOnInput(),
          bracketMatching(),
          closeBrackets(),
          highlightSelectionMatches(),
          search({ top: true }),
          isTypst(file.path) ? typst : [],
          isTypst(file.path) && this.events.ide ? intelligence(this.events.ide, file.path, () => file.text.toString()) : [],
          marks,
          suggestionsField,
          commentsField,
          problemTooltip,
          makeSuggestionTooltip((id) => this.events.authorName?.(id) ?? id),
          remoteCursors,
          look,
          placeholder("This file is empty. Start typing."),
          this.writable.of(EditorState.readOnly.of(this.readOnly)),
          EditorView.contentAttributes.of({ "aria-label": `Source of ${file.path}`, spellcheck: "false", autocapitalize: "off", tabindex: "0" }),
          keymap.of([...completionKeymap, ...closeBracketsKeymap, ...searchKeymap, ...defaultKeymap, indentWithTab]),
          EditorView.domEventHandlers({ keydown: () => void (metrics.typedAt = performance.now()) }),
          EditorView.updateListener.of((update) => {
            if (update.selectionSet || update.docChanged) this.report(update.state)
          }),
        ],
      }),
    })
    this.view = view
    metrics.text = () => view.state.doc.toString()
    metrics.selections = () => view.state.selection.ranges.map((r) => ({ from: r.from, to: r.to }))
    metrics.insert = (text) => {
      if (!this.readOnly) view.dispatch(view.state.replaceSelection(text))
    }
    if (select) view.dispatch({ effects: EditorView.scrollIntoView(selection.main, { y: "center" }) })
    else if (place) requestAnimationFrame(() => this.view === view && (view.scrollDOM.scrollTop = place.top))
    this.refreshSuggestions()
    if (hadFocus || select) this.focus()
    this.report(view.state)
  }

  private report(state: EditorState): void {
    if (this.revealing) return
    const main = state.selection.main
    const line = state.doc.lineAt(main.head)
    const raw = this.text?.toString()
    const anchor = raw !== undefined ? cmToLoroOffset(raw, main.anchor) : main.anchor
    const head = raw !== undefined ? cmToLoroOffset(raw, main.head) : main.head
    this.events.cursor(line.number, main.head - line.from + 1, Math.abs(main.head - main.anchor), anchor, head)
  }

  /** The id of the file on screen. */
  get current(): string | undefined {
    return this.file
  }

  setReadOnly(readOnly: boolean): void {
    if (this.readOnly === readOnly) return
    this.readOnly = readOnly
    this.view?.dispatch({ effects: this.writable.reconfigure(EditorState.readOnly.of(readOnly)) })
  }

  /** Enables or disables suggesting mode; pass the authenticated account ID when suggesting. */
  setSuggesting(author: string | undefined): void {
    this.suggestingAuthor = author
  }

  /** Refreshes inline `ins`/`del` decorations from the open file's Loro text. */
  refreshSuggestions(): void {
    if (!this.view || !this.text || !this.file || !this.filePath) return
    const raw = this.text.toString()
    const spans = listSuggestions(this.text, this.file, this.filePath).map((s) => ({
      ...s,
      from: loroToCmOffset(raw, s.from),
      to: loroToCmOffset(raw, s.to),
    }))
    this.view.dispatch({ effects: setSuggestions.of(spans) })
  }

  /** Highlights comment thread anchors in the open file. */
  setCommentAnchors(anchors: CommentAnchor[]): void {
    if (!this.view) return
    const raw = this.text?.toString()
    const mapped =
      raw !== undefined ? anchors.map((c) => ({ ...c, from: loroToCmOffset(raw, c.from), to: loroToCmOffset(raw, c.to) })) : anchors
    this.view.dispatch({ effects: setCommentAnchors.of(mapped) })
  }

  /** Underlines the problems of the open file. */
  setProblems(list: Mark[]): void {
    if (!this.view) return
    const raw = this.text?.toString()
    const mapped = raw !== undefined ? list.map((m) => ({ ...m, from: loroToCmOffset(raw, m.from), to: loroToCmOffset(raw, m.to) })) : list
    this.view.dispatch({ effects: setMarks.of(mapped) })
  }

  setCursors(cursors: RemoteCursor[]): void {
    if (!this.view) return
    const raw = this.text?.toString()
    const mapped =
      raw !== undefined ? cursors.map((c) => ({ ...c, anchor: loroToCmOffset(raw, c.anchor), head: loroToCmOffset(raw, c.head) })) : cursors
    showCursors(this.view, mapped)
  }

  /** Selects a range of the open file and scrolls it into view. */
  reveal(from: number, to: number): void {
    const view = this.view
    if (!view) return
    const raw = this.text?.toString()
    const cmFrom = raw !== undefined ? loroToCmOffset(raw, from) : from
    const cmTo = raw !== undefined ? loroToCmOffset(raw, to) : to
    const length = view.state.doc.length
    const range = EditorSelection.single(Math.min(cmFrom, length), Math.min(cmTo, length))
    this.revealing = true
    try {
      view.dispatch({ selection: range, effects: EditorView.scrollIntoView(range.main, { y: "center" }) })
    } finally {
      this.revealing = false
    }
  }

  /**
   * Puts the keyboard in the text, one task later. A key that led here, such
   * as Enter on a search result, is still being handled; focusing at once
   * would let that same key type into the text.
   */
  focus(): void {
    const view = this.view
    setTimeout(() => this.view === view && view?.focus())
  }

  run(command: EditorCommand): void {
    const view = this.view
    if (!view) return
    view.focus()
    if (command === "find") openSearchPanel(view)
    else if (command === "next-occurrence") selectNextOccurrence(view)
    else if (command === "goto-line") gotoLine(view)
    else if (command === "undo") this.binding?.undo(view)
    else this.binding?.redo(view)
  }

  /** Inserts text at the current selection (or replaces the selection) and focuses the editor. */
  insertText(text: string): boolean {
    const view = this.view
    if (!view || this.readOnly) return false
    view.dispatch(view.state.replaceSelection(text))
    this.focus()
    return true
  }

  /** Closes the view, as when the open file was deleted. */
  close(): void {
    metrics.text = () => ""
    metrics.selections = () => []
    metrics.insert = () => {}
    this.view?.destroy()
    this.view = undefined
    this.file = undefined
    this.filePath = undefined
    this.text = undefined
    this.binding = undefined
  }

  destroy(): void {
    this.close()
    for (const manager of this.undoManagers.values()) manager.free()
    this.undoManagers.clear()
  }
}
