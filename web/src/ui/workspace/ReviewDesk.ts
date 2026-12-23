/**
 * The paper and its notes. Pages and notes share one scrollport, so a note
 * stays beside its passage; Text view shows the same paper as ordinary text.
 */
import { Schema } from "effect"
import { Component, Mount, UiSchema } from "effect/ui"
import { Html, HtmlSubscription } from "effect/ui/html"
import type { ReadingBlock } from "../../compiler/protocol"
import type { Location } from "../../workspace/locations"
import type { StudioEvent, StudioSession } from "../../workspace/session"
import { act, followUp } from "../shared/act"
import { button, iconButton, waiting } from "../shared/controls"
import { focusOn, focusWhenThere, holdFocus, showPassage } from "../shared/dom"
import { bytes, cleanQuote } from "../shared/format"
import { announce, failure } from "../shared/notifications"
import { opaque } from "../shared/opaque"
import { issue, onCommand } from "./commands"
import { Composer, composerView, selectionBar } from "./Composer"
import { deskToolbar, nextStep, percentOf } from "./DeskToolbar"
import { deskWatch, type Paper, type WatchEvent } from "./deskWatch"
import { clamp, limits } from "./layout"
import { holds, neighbour, rangeOf, type Notes, type Snapshot } from "./notes"
import { errorsOf, problemList } from "./Problems"
import { blockName, passages, settle, trimmed, type Passage, type TextMark } from "./reading"
import { decideAll, Draft, NamesSchema, railHeader, ReviewRail, Shown, visible } from "./ReviewRail"
import { Divider } from "./SplitPane"
import { textView } from "./TextView"

const Selection = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  quote: Schema.String,
  range: Schema.NullOr(opaque<Location>("Location")),
  held: opaque<() => Location | undefined>("Held"),
  error: Schema.NullOr(Schema.String),
})
type Selection = typeof Selection.Type
const Blocks = opaque<readonly ReadingBlock[]>("Blocks")
const Message = UiSchema.TaggedEnum({
  Desk: { event: opaque<StudioEvent>("StudioEvent") },
  Watch: { event: opaque<WatchEvent>("WatchEvent") },
  Selected: { selection: Schema.NullOr(Selection) },
  Compose: { kind: Schema.Literals(["comment", "edit"]) },
  ComposeAnywhere: {},
  ComposeAt: { composer: Schema.NullOr(Composer) },
  ComposeBlock: { block: opaque<ReadingBlock>("Block") },
  Passage: { index: Schema.Number },
  Typed: { text: Schema.String },
  CancelComposer: {},
  Reopen: {},
  Post: {},
  Posted: { id: Schema.NullOr(Schema.String) },
  Refused: { message: Schema.String },
  SelectionSource: {},
  Escape: {},
  Mode: { mode: Schema.Literals(["pages", "text"]) },
  ToggleMode: {},
  View: { view: Schema.Literals(["written", "applied", "original"]) },
  Page: { page: Schema.Number },
  FocusPage: {},
  Zoom: { value: Schema.String },
  Issue: { id: Schema.Literals(["source", "typeset", "shortcuts"]) },
  Follow: { on: Schema.Boolean },
  Step: { by: Schema.Literals([1, -1]) },
  Note: { id: Schema.String },
  Shown: { shown: Shown },
  Menu: { value: Schema.String },
  DecideAll: {},
  DecidedAll: { count: Schema.Number },
  CloseDecide: {},
  Drafted: { draft: Schema.NullOr(Draft) },
  CloseNotes: {},
  Width: { value: Schema.Number, done: Schema.Boolean },
  ShowSource: { range: opaque<Location>("Location"), id: Schema.String },
  PickProblem: { index: Schema.Number },
  CloseProblems: {},
  ShowProblems: {},
  Undone: {},
  DismissHint: {},
  Failed: { message: Schema.String },
})
const none = () => Component.noop
const failed = (message: string) => Message.Failed({ message })
const onEscape = HtmlSubscription.onDocument("keydown", (k) => (k.key === "Escape" ? Message.Escape() : undefined))
const HINT = "nisaba.hint.comment"
const hintSeen = () => {
  try {
    return localStorage.getItem(HINT) !== null
  } catch {
    return true
  }
}
/** The selection as the interface needs it: where to stand, the words, and the source under them. */
function selectionOf(studio: StudioSession, event: Extract<StudioEvent, { type: "selection" }>): Selection | null {
  const scene = document.querySelector("[data-scene]")?.getBoundingClientRect()
  const paper = document.querySelector("[data-paper-lane]")?.getBoundingClientRect()
  const box = studio.anchor?.getBoundingClientRect()
  if (!scene || !paper || !box?.width) return null
  const x = Math.max(8, Math.min(box.left, paper.right - 372) - scene.left)
  const y = box.bottom + 8 - scene.top
  const found = event.range && studio.original(event.range)
  const range = found && trimmed(studio.read(found.fileId) ?? "", found)
  return {
    x,
    y,
    quote: document.getSelection()?.toString().replace(/\s+/g, " ").trim() ?? "",
    range: range ?? null,
    held: range ? studio.hold(range) : () => undefined,
    error: range
      ? null
      : event.range
        ? "This selection comes from more than one place in the source. Select less."
        : event.error === "This selection has no source range."
          ? "This text is generated. Select text next to it, or open the source."
          : (event.error ?? null),
  }
}
const composerFor = (kind: "comment" | "edit", studio: StudioSession, s: Selection): Composer | null => {
  if (!s.range) return null
  const source = studio.read(s.range.fileId)?.slice(s.range.from, s.range.to) ?? ""
  return {
    kind,
    text: kind === "edit" ? source : "",
    quote: kind === "edit" ? source : s.quote || cleanQuote(source),
    held: s.held,
    at: { x: s.x, y: s.y },
    block: null,
    passages: [],
    passage: 0,
    open: true,
    error: null,
  }
}
/** The source under a passage of the text, also when someone typed above it since the paper was typeset. */
const placeOf = (studio: StudioSession, passage: Passage) => studio.original(settle(studio.shown(passage.range.path) ?? "", passage))
/** Back to the Comment button of the block, or to the paper when an edit took the block away. */
const returnTo = (block: string | null) => holdFocus(block ? `#comment-${CSS.escape(block)}|[data-desk]` : "[data-desk]")
const composerForBlock = (studio: StudioSession, block: ReadingBlock): Composer | null => {
  const all = passages(block, document.documentElement.lang || "en")
  const range = all[0] && placeOf(studio, all[0])
  if (!range) return null
  return {
    kind: "comment",
    text: "",
    quote: all[0]!.text,
    held: studio.hold(range),
    at: null,
    block: block.id,
    passages: all,
    passage: 0,
    open: true,
    error: null,
  }
}

export const ReviewDesk = Html.component({
  name: "ReviewDesk",
  props: Schema.Struct({
    studio: opaque<StudioSession>("Studio"),
    snap: opaque<Snapshot>("Snapshot"),
    notes: opaque<Notes>("Notes"),
    names: NamesSchema,
    me: Schema.String,
    label: Schema.String,
    side: Schema.Literals(["lane", "over", "none"]),
    notesWidth: Schema.Number,
    total: Schema.Number,
    sourceOpen: Schema.Boolean,
    follow: Schema.Boolean,
    /** Focus shows no toolbar. */
    bare: Schema.Boolean,
    problemsOpen: Schema.Boolean,
    /** What is selected in the source, for commenting from there. */
    selected: Schema.NullOr(opaque<Location>("Location")),
  }),
  model: Schema.Struct({
    paper: opaque<Paper>("Paper"),
    zoom: Schema.Struct({ mode: Schema.Literals(["width", "page", "percent"]), factor: Schema.Number }),
    loading: Schema.Number,
    blocks: Blocks,
    selection: Schema.NullOr(Selection),
    pressing: Schema.Boolean,
    composer: Schema.NullOr(Composer),
    posting: Schema.Boolean,
    shown: Shown,
    draft: Schema.NullOr(Draft),
    deciding: Schema.NullOr(Schema.Literals(["accept", "reject"])),
    hint: Schema.Boolean,
  }),
  message: Message,
  events: UiSchema.TaggedEnum({
    ShowSource: { range: opaque<Location>("Location"), id: Schema.NullOr(Schema.String) },
    Follow: { on: Schema.Boolean },
    Notes: { open: Schema.Boolean },
    Paper: {},
    NotesWidth: { value: Schema.Number, done: Schema.Boolean },
    PickProblem: { index: Schema.Number },
    CloseProblems: {},
    ShowProblems: {},
  }),
}).make({
  init: () => ({
    paper: { page: 0, count: 0, scale: 1, fitPage: 1 },
    zoom: { mode: "width", factor: 1 },
    loading: 0,
    blocks: [],
    selection: null,
    pressing: false,
    composer: null,
    posting: false,
    shown: { comments: true, edits: true, resolved: false },
    draft: null,
    deciding: null,
    hint: !hintSeen(),
  }),
  subscriptions: ({ model }) => [
    onCommand({
      comment: Message.ComposeAnywhere(),
      "next-note": Message.Step({ by: 1 }),
      "previous-note": Message.Step({ by: -1 }),
      "undo-decision": Message.Menu({ value: "undo" }),
      "text-view": Message.ToggleMode(),
    }),
    ...(model.selection ? [onEscape] : []),
  ],
  update: {
    Desk: ($, { event }) => {
      const { studio } = $.props
      switch (event.type) {
        case "loading":
          return $.evolve({ loading: event.bytes })
        case "blocks":
          return $.evolve({ blocks: event.blocks })
        case "selection":
          return $.evolve({}).run(act("ReadSelection", () => selectionOf(studio, event), (selection) => Message.Selected({ selection }), failed))
        case "marks": {
          // Marks on top of each other take turns.
          const at = event.ids.indexOf($.props.snap.activeId ?? "")
          const id = event.ids[(at + 1) % event.ids.length]
          return id ? $.evolve({}).run(followUp(Message.Note({ id }))) : $.model
        }
      }
      return $.model
    },
    Watch: ($, { event }) => {
      switch (event.type) {
        case "paper": {
          const next = $.evolve({ paper: event.paper })
          const { zoom } = $.model
          // A chosen percentage or whole page is kept when the pane changes its width.
          if (zoom.mode === "page" && Math.abs(event.paper.fitPage - zoom.factor) > 0.01) return next.run(followUp(Message.Zoom({ value: "page" })))
          return next
        }
        case "pressed":
          return event.down
            ? $.model.selection || !$.model.pressing
              ? $.evolve({ pressing: true, selection: null })
              : $.model
            : $.model.pressing
              ? $.evolve({ pressing: false })
              : $.model
        case "key":
          if ($.props.snap.prefs.previewMode === "text") return $.model
          return $.evolve({}).run(followUp(event.does === "page" ? Message.FocusPage() : Message.Zoom({ value: event.does })))
        case "wheel": {
          const factor = clamp($.model.zoom.factor * event.by, 0.25, 4)
          return $.evolve({ zoom: { mode: "percent", factor } }).run(act("Zoom", () => $.props.studio.zoom(factor, event.y), none, failed))
        }
      }
    },
    Selected: ($, { selection }) => ($.model.composer?.open ? $.model : $.evolve({ selection })),
    Compose: ($, { kind }) => {
      const composer = $.model.selection && composerFor(kind, $.props.studio, $.model.selection)
      return composer ? $.evolve({ composer, selection: null }).run(focusOn("#composer-text")) : $.model
    },
    ComposeAnywhere: ($) => {
      const { studio, selected, sourceOpen, snap } = $.props
      if (!studio.commentable) return $.evolve({}).run(announce("You can read this paper, but not comment on it."))
      if ($.model.selection?.range) return $.evolve({}).run(followUp(Message.Compose({ kind: "comment" })))
      const { blocks } = $.model
      return $.evolve({}).run(
        act(
          "ComposeAnywhere",
          (): Composer | null => {
            const row = document.activeElement?.closest("[data-block]")?.getAttribute("data-block")
            const block = snap.prefs.previewMode === "text" ? blocks.find((b) => b.id === row) : undefined
            if (block) return composerForBlock(studio, block)
            if (!sourceOpen || !selected || selected.from === selected.to) return null
            const quote = cleanQuote(studio.read(selected.fileId)?.slice(selected.from, selected.to) ?? "")
            return { kind: "comment", text: "", quote, held: studio.hold(selected), at: null, block: null, passages: [], passage: 0, open: true, error: null }
          },
          (composer) => Message.ComposeAt({ composer }),
          failed,
        ),
      )
    },
    ComposeAt: ($, { composer }) =>
      composer
        ? $.evolve({ composer, selection: null })
            .emit({ _tag: "Paper" })
            .run(focusOn("#composer-text"))
        : $.evolve({}).run(failure("Select the text to comment on first", "On the page, in the source, or with Comment beside a paragraph in Text.")),
    ComposeBlock: ($, { block }) => {
      const composer = composerForBlock($.props.studio, block)
      return composer
        ? $.evolve({ composer }).run(focusOn("#composer-text"))
        : $.evolve({}).run(failure("This text comes from more than one place in the source", "Open the source and comment there."))
    },
    Passage: ($, { index }) => {
      const { composer } = $.model
      const passage = composer?.passages[index]
      const range = passage && placeOf($.props.studio, passage)
      if (!composer || !passage) return $.model
      if (!range) return $.evolve({ composer: { ...composer, error: "This sentence comes from more than one place in the source." } })
      return $.evolve({ composer: { ...composer, passage: index, quote: passage.text, held: $.props.studio.hold(range), error: null } })
    },
    Typed: ($, { text }) => ($.model.composer ? $.evolve({ composer: { ...$.model.composer, text, error: null } }) : $.model),
    // A draft with words in it is kept; an empty one, or an untouched edit, is not worth keeping.
    CancelComposer: ($) => {
      const c = $.model.composer
      if (!c) return $.model
      const keep = c.text.trim() !== "" && !(c.kind === "edit" && c.text === c.quote)
      const next = $.evolve({ composer: keep ? { ...c, open: false } : null })
      return (keep ? next.run(announce("Your draft is kept.")) : next).run(returnTo(c.block))
    },
    Reopen: ($) => {
      const c = $.model.composer
      return c ? $.evolve({ composer: { ...c, open: true } }).run(focusOn("#composer-text")) : $.model
    },
    Post: ($) => {
      const c = $.model.composer
      if (!c || $.model.posting) return $.model
      if (!c.text.trim() && c.kind === "comment") return $.evolve({ composer: { ...c, error: "Write a comment first." } })
      if (c.kind === "edit" && c.text === c.quote) return $.evolve({ composer: { ...c, error: "Change the text first." } })
      const { studio } = $.props
      return $.evolve({ posting: true }).run(
        act(
          "Post",
          () => {
            const range = c.held()
            if (!range || range.from === range.to) throw Error("This passage was deleted. Copy your text and select another one.")
            if (c.kind === "comment") return studio.comment(range, c.text)
            studio.suggest(range, c.text)
            return null
          },
          (id) => Message.Posted({ id }),
          (message) => Message.Refused({ message }),
        ),
      )
    },
    Posted: ($, { id }) => {
      const c = $.model.composer
      const block = c?.block ? $.model.blocks.find((b) => b.id === c.block) : undefined
      const { notes } = $.props
      const words = id ? `Comment added${block ? ` to ${blockName(block)}` : ""}. ${notes.comments + 1} open.` : `Edit suggested. ${notes.edits + 1} open.`
      return $.evolve({ composer: null, posting: false, shown: { ...$.model.shown, ...(id ? { comments: true } : { edits: true }) } }).run(
        announce(words),
        !c?.block && id ? focusWhenThere(`#note-${CSS.escape(id)}`) : returnTo(c?.block ?? null),
      )
    },
    Refused: ($, { message }) => $.evolve({ posting: false, ...($.model.composer ? { composer: { ...$.model.composer, error: message } } : {}) }),
    SelectionSource: ($) => {
      const range = $.model.selection?.range
      return range ? $.evolve({ selection: null }).emit({ _tag: "ShowSource", range, id: null }) : $.model
    },
    Escape: ($) => $.evolve({ selection: null }),
    Mode: ($, { mode }) => {
      const { studio } = $.props
      return $.evolve({ selection: null }).run(act("Mode", () => studio.configure(() => ({ previewMode: mode })), none, failed))
    },
    ToggleMode: ($) => $.evolve({}).run(followUp(Message.Mode({ mode: $.props.snap.prefs.previewMode === "text" ? "pages" : "text" }))),
    View: ($, { view }) => $.evolve({}).run(act("View", () => $.props.studio.setView(view), none, failed)),
    Page: ($, { page }) => {
      const to = clamp(page, 0, $.model.paper.count - 1)
      return $.evolve({}).run(act("Page", () => $.props.studio.page(to), none, failed))
    },
    FocusPage: ($) => $.evolve({}).run(focusOn("#page-field")),
    Zoom: ($, { value }) => {
      const { paper, zoom } = $.model
      const percent = percentOf(zoom, paper)
      const next =
        value === "width"
          ? { mode: "width" as const, factor: 1 }
          : value === "page"
            ? { mode: "page" as const, factor: paper.fitPage }
            : { mode: "percent" as const, factor: (value === "in" ? nextStep(percent, 1) : value === "out" ? nextStep(percent, -1) : Number(value)) / 100 / paper.scale }
      return $.evolve({ zoom: next }).run(act("Zoom", () => $.props.studio.zoom(next.factor), none, failed))
    },
    Issue: ($, { id }) => $.evolve({}).run(issue(id)),
    Follow: ($, { on }) => $.evolve({}).emit({ _tag: "Follow", on }),
    Step: ($, { by }) => {
      const { notes, snap } = $.props
      const next = neighbour(visible(notes.placed, $.model.shown), snap.activeId ?? "", by)
      return next ? $.evolve({}).run(followUp(Message.Note({ id: next.id })), focusOn(`#note-${next.id}`)) : $.evolve({}).run(announce("No more notes."))
    },
    Note: ($, { id }) => {
      const { studio, notes, snap } = $.props
      const note = notes.placed.find((n) => holds(n, id))
      return $.evolve({})
        .emit({ _tag: "Notes", open: true })
        .run(
          act("Activate", () => (note ? studio.reveal(rangeOf(note, snap), id) : studio.activate(id)), none, failed),
          showPassage(note && note.kind !== "comment" ? note.ids : [id]),
        )
    },
    Shown: ($, { shown }) => $.evolve({ shown }),
    Menu: ($, { value }) => {
      if (value === "resolved") return $.evolve({ shown: { ...$.model.shown, resolved: !$.model.shown.resolved } })
      if (value !== "undo") return $.evolve({ deciding: value === "accept" ? "accept" : "reject" })
      return $.evolve({}).run(
        act(
          "UndoDecision",
          () => {
            if (!$.props.studio.undoDecision()) throw Error("This text has changed since. Undo is not possible.")
          },
          () => Message.Undone(),
          failed,
        ),
      )
    },
    Undone: ($) => $.evolve({}).run(announce("Last decision undone.")),
    ShowProblems: ($) => $.evolve({}).emit({ _tag: "ShowProblems" }),
    DecideAll: ($) => {
      const action = $.model.deciding
      const ids = $.props.notes.edits
      if (!action) return $.model
      return $.evolve({}).run(act("DecideAll", () => $.props.studio.decide(action), () => Message.DecidedAll({ count: ids }), failed))
    },
    DecidedAll: ($, { count }) =>
      $.evolve({ deciding: null }).run(announce(`${$.model.deciding === "accept" ? "Accepted" : "Rejected"} ${count}. No edits left.`), focusOn("#notes-heading")),
    CloseDecide: ($) => $.evolve({ deciding: null }),
    Drafted: ($, { draft }) => $.evolve({ draft }),
    CloseNotes: ($) => $.evolve({}).emit({ _tag: "Notes", open: false }).run(focusOn("[data-desk]")),
    Width: ($, { value, done }) => $.evolve({}).emit({ _tag: "NotesWidth", value, done }),
    ShowSource: ($, { range, id }) => $.evolve({}).emit({ _tag: "ShowSource", range, id }),
    PickProblem: ($, { index }) => $.evolve({}).emit({ _tag: "PickProblem", index }),
    CloseProblems: ($) => $.evolve({}).emit({ _tag: "CloseProblems" }),
    DismissHint: ($) =>
      $.evolve({ hint: false }).run(
        act(
          "DismissHint",
          () => {
            try {
              localStorage.setItem(HINT, "1")
            } catch {
              /* Blocked storage: the line comes back next time. */
            }
          },
          none,
          none,
        ),
      ),
    Failed: ($, { message }) => $.evolve({ deciding: null }).run(failure(message)),
  },
  view: (h, m) => {
    const { studio, snap, notes, names, me, side, bare } = h.props
    const text = snap.prefs.previewMode === "text"
    const missing = snap.files.length > 0 && !snap.files.some((f) => f.path === snap.entry)
    const stale = errorsOf(snap) > 0 && (text ? m.blocks.length > 0 : m.paper.count > 0)
    const lane = side === "lane"
    const c = m.composer
    const composer = () =>
      composerView(h, c!, {
        typed: (text) => Message.Typed({ text }),
        passage: (index) => Message.Passage({ index }),
        post: Message.Post(),
        cancel: Message.CancelComposer(),
        busy: m.posting,
      })
    // Under its block in Text view; elsewhere it has to stand somewhere, so it goes on top.
    const inBlock = c?.open && text && c.block !== null && m.blocks.some((b) => b.id === c.block)
    const onPage = c?.open && !text && c.at !== null
    const header = (close: boolean) =>
      railHeader(h, {
        notes,
        shown: m.shown,
        canUndo: snap.canUndoDecision,
        editable: studio.editable,
        onShown: (shown) => Message.Shown({ shown }),
        onPick: (value) => Message.Menu({ value }),
        ...(close ? { onClose: Message.CloseNotes() } : {}),
      })
    const rail = (part: "placed" | "loose" | "all") =>
      ReviewRail(h, {
        key: "rail-" + part,
        props: { studio, snap, notes, names, me, shown: m.shown, draft: m.draft, part },
        onEmit: {
          Drafted: ({ draft }) => Message.Drafted({ draft }),
          ShowSource: ({ range, id }) => Message.ShowSource({ range, id }),
        },
      })
    const marks: TextMark[] = [
      ...snap.threads.filter((t) => !t.resolved && !t.removed && m.shown.comments).map((t) => ({ id: t.id, kind: "comment" as const, fileId: t.fileId, from: t.start, to: t.end })),
      ...(m.shown.edits ? snap.suggestions.map((s) => ({ id: s.id, kind: s.kind, fileId: s.fileId, from: s.from, to: s.to })) : []),
    ]
    const authors = new Map([...snap.threads.map((t) => [t.id, t.messages[0]?.author ?? ""] as const), ...snap.suggestions.map((s) => [s.id, s.author] as const)])
    const looseCount = visible(notes.unplaced, m.shown).length + (m.shown.comments ? notes.removed.length : 0) + (m.shown.resolved ? notes.resolved.length : 0)
    return h.div.class("flex h-full min-w-0 flex-col").children(
      h.h2.id("paper-heading").class("sr-only").attr("tabindex", "-1").children(`Paper, ${h.props.label}`),
      h.div.class("relative flex min-h-0 flex-1 flex-col").children(
        h.div
          .class("shrink-0 border-b border-line", bare && !lane && "hidden")
          .style({ display: "grid", gridTemplateColumns: lane ? `minmax(0,1fr) ${h.props.notesWidth}px` : "minmax(0,1fr)" })
          .children(
            deskToolbar(h, {
              label: h.props.label,
              sourceOpen: h.props.sourceOpen,
              text,
              view: snap.view,
              paper: m.paper,
              zoom: m.zoom,
              follow: h.props.follow,
              draft: c !== null && !c.open,
              onSource: Message.Issue({ id: "source" }),
              onTypeset: Message.Issue({ id: "typeset" }),
              onMode: (mode) => Message.Mode({ mode }),
              onView: (view) => Message.View({ view }),
              onPage: (page) => Message.Page({ page }),
              onZoom: (value) => Message.Zoom({ value }),
              onFollow: (on) => Message.Follow({ on }),
              onDraft: Message.Reopen(),
            }),
            lane && header(false),
          ),
        studio.commentable &&
          m.hint &&
          !text &&
          !bare &&
          h.div
            .class("relative z-4 flex shrink-0 items-center gap-2 border-b border-line bg-accent-soft py-0.5 pr-1 pl-3 text-note")
            .children(
              h.p.class("flex-1").children("Select any text to comment, or switch to Text to comment by paragraph."),
              iconButton(h, { icon: "close", label: "Dismiss this hint", onPress: Message.DismissHint() }),
            ),
        missing &&
          h.div
            .class("relative z-4 flex shrink-0 items-center gap-3 border-b border-line bg-warn-soft px-3 py-1.5")
            .attr("role", "status")
            .children(h.p.class("flex-1").children("This manuscript was deleted, or never existed."), button(h, { label: "Choose another", small: true, onPress: Message.Issue({ id: "typeset" }) })),
        c?.open && !inBlock && !onPage && h.div.class("relative z-4 shrink-0 border-b border-line bg-base p-3").children(h.div.class("mx-auto max-w-xl").children(composer())),
        h.div
          .class("relative flex min-h-0 flex-1")
          .onMount(deskWatch(studio)({ revision: 0 }).pipe(Mount.map((event) => Message.Watch({ event }))))
          .children(
            stale &&
              h.div
                .class("pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center px-2")
                .style({ paddingInlineEnd: lane ? `${h.props.notesWidth}px` : "0" })
                .children(
                  h.p
                    .class("pointer-events-auto flex min-h-7 items-center gap-2 rounded-note border border-warn bg-warn-soft px-2.5 py-0.5 text-note text-ink")
                    .children("Showing the last version without errors.", !h.props.problemsOpen && button(h, { label: "Show errors", small: true, onPress: Message.ShowProblems() })),
                ),
            h.div
              .class("[container-type:size] min-w-0 flex-1 scroll-py-4 bg-desk focus-visible:-outline-offset-2", stale && "dimmed", snap.places.size > 0 && "has-marks")
              .attrs({ tabindex: "0", role: "region", "aria-label": lane ? "Pages and notes" : text ? "Paper as text" : "Pages" })
              .onMount(studio.DeskMount({ revision: 0 }).pipe(Mount.map((event) => Message.Desk({ event }))))
              .children(
                h.div
                  .class("min-h-full")
                  .attr("data-scene", "")
                  .children(
                    h.div.key("paper-lane").class("px-6 py-6 max-tablet:px-2").attrs({ "data-paper-lane": "", tabindex: "0" }),
                    text &&
                      h.div
                        .key("text-lane")
                        .class("min-w-0 flex-1 self-stretch bg-surface")
                        .style({ "--text-view-size": `${snap.prefs.textViewFontSize}px` })
                        .children(
                          textView(h, {
                            blocks: m.blocks,
                            marks,
                            authors,
                            names,
                            active: snap.activeId,
                            boundaries: snap.prefs.srMarkBoundaries,
                            commentable: studio.commentable,
                            editable: studio.editable,
                            shownNotes: side === "none" ? new Set() : new Set([...notes.placed, ...notes.unplaced].map((n) => n.id)),
                            locate: (r) => studio.original(r),
                            sourceOf: (r) => {
                              const at = studio.original(r)
                              return at && studio.read(at.fileId)?.slice(at.from, at.to)
                            },
                            onNote: (id) => Message.Note({ id }),
                            onComment: (block) => Message.ComposeBlock({ block }),
                            composing: inBlock ? c.block! : undefined,
                            composer,
                          }),
                        ),
                    h.section
                      .key("note-lane")
                      .id("notes")
                      .class(lane ? "shrink-0 self-stretch border-l border-line bg-base" : "hidden", lane && text && "sticky top-0 h-[100cqh] self-start overflow-y-auto")
                      .attrs({ "data-note-lane": "", "aria-label": "Notes" })
                      .style({ width: `${h.props.notesWidth}px` })
                      .children(
                        lane &&
                          h.div.class("relative mx-3", text && "py-3").children(
                            looseCount > 0 && h.div.attr("data-loose-notes", "").class("flow-root pt-1").children(rail("loose")),
                            h.div.attr("data-placed-notes", "").children(rail("placed")),
                          ),
                        lane &&
                          !visible(notes.placed, m.shown).length &&
                          looseCount === 0 &&
                          h.p
                            .class("p-4 text-ink-2")
                            .children(
                              notes.resolved.length && !m.shown.resolved
                                ? "Every comment is resolved."
                                : studio.commentable
                                  ? "No comments yet. Select text on the page, or switch to Text and choose Comment beside a paragraph."
                                  : "No comments yet.",
                            ),
                      ),
                    h.svg.key("tie").attrs({ "data-tie": "", "aria-hidden": "true" }),
                    m.selection &&
                      !m.pressing &&
                      !text &&
                      h.div
                        .key("selection")
                        .class("absolute z-3")
                        .style({ left: `${m.selection.x}px`, top: `${m.selection.y}px` })
                        .children(
                          selectionBar(h, {
                            error: m.selection.error,
                            commentable: studio.commentable,
                            onComment: Message.Compose({ kind: "comment" }),
                            onEdit: Message.Compose({ kind: "edit" }),
                            onSource: Message.SelectionSource(),
                            onClose: Message.Escape(),
                          }),
                        ),
                    onPage && h.div.key("composer").class("absolute z-3 w-90 max-w-[calc(100%-1rem)]").style({ left: `${c.at!.x}px`, top: `${c.at!.y}px` }).children(composer()),
                  ),
              ),
            m.paper.count === 0 &&
              !missing &&
              h.div
                .class("pointer-events-none absolute inset-x-0 top-10 flex justify-center")
                .attr("role", "status")
                .children(
                  errorsOf(snap) > 0
                    ? h.p.class("rounded-note border border-line bg-surface px-4 py-2").children("The paper has an error, so there are no pages yet.")
                    : waiting(h, m.loading ? `Loading the typesetter, ${bytes(m.loading)}` : "Typesetting…"),
                ),
            side === "over" &&
              h.section
                .key("notes-over")
                .id("notes-list")
                .class("absolute inset-y-0 right-0 z-4 flex w-88 max-w-full flex-col border-l border-line bg-base shadow-float max-tablet:w-full")
                .attr("aria-label", "Notes")
                .children(h.div.class("border-b border-line bg-surface").children(header(true)), h.div.class("min-h-0 flex-1 overflow-y-auto p-3").attrs({ tabindex: "0", role: "group", "aria-label": "List of notes" }).children(rail("all"))),
          ),
        lane &&
          h.div
            .key("notes-divider-wrap")
            .class("absolute inset-y-0 z-3 flex")
            .style({ right: `${h.props.notesWidth - 1}px` })
            .children(
              Divider(h, {
                key: "notes-divider",
                props: {
                  name: "Resize paper and notes",
                  pane: "Notes",
                  controls: "notes",
                  value: h.props.notesWidth,
                  min: limits.notes.min,
                  max: limits.notes.max,
                  normal: limits.notes.normal,
                  total: h.props.total,
                  after: true,
                  collapsible: true,
                },
                onEmit: { Resized: ({ value, done }) => Message.Width({ value, done }), Collapsed: () => Message.CloseNotes() },
              }),
            ),
      ),
      h.props.problemsOpen && snap.problems.length > 0 && problemList(h, { studio, snap, onPick: (index) => Message.PickProblem({ index }), onClose: Message.CloseProblems() }),
      m.deciding &&
        decideAll(h, {
          action: m.deciding,
          count: notes.edits,
          files: new Set(snap.suggestions.map((s) => s.fileId)).size,
          onConfirm: Message.DecideAll(),
          onClose: Message.CloseDecide(),
        }),
    )
  },
})
