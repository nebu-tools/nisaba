/** The notes beside the paper: comments and suggested edits, with the decisions on them. */
import { Schema } from "effect"
import { Component, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import type { StudioSession } from "../../workspace/session"
import type { Location } from "../../workspace/locations"
import { act } from "../shared/act"
import { colorOf } from "../../sync/presence"
import { avatar, button, confirm, iconButton, MenuButton, textArea, toggle } from "../shared/controls"
import { focusOn, showPassage } from "../shared/dom"
import { cleanQuote, firstWords, fullDate, initials, plural, shortDate, visibleText } from "../shared/format"
import { announce, failure } from "../shared/notifications"
import { opaque } from "../shared/opaque"
import { decisionName, deleted, editVerb, holds, inserted, neighbour, rangeOf, type CommentNote, type EditNote, type Note, type Notes, type Snapshot } from "./notes"

const Studio = opaque<StudioSession>("Studio")
const Snap = opaque<Snapshot>("Snapshot")
const NotesSchema = opaque<Notes>("Notes")
const NoteSchema = opaque<Note>("Note")
const Place = opaque<Location>("Location")
export const Draft = Schema.Struct({ id: Schema.String, text: Schema.String, message: Schema.NullOr(Schema.String) })
export const Shown = Schema.Struct({ comments: Schema.Boolean, edits: Schema.Boolean, resolved: Schema.Boolean })
type Shown = typeof Shown.Type
export type Names = Readonly<Record<string, string>>
export const NamesSchema = opaque<Names>("Names")
export const nameOf = (names: Names, id: string) => names[id] ?? "Someone"

const Message = UiSchema.TaggedEnum({
  Activated: { note: NoteSchema, scroll: Schema.Boolean },
  Step: { from: Schema.String, by: Schema.Literals([1, -1]) },
  StartReply: { note: NoteSchema, message: Schema.NullOr(Schema.String), text: Schema.String },
  Typed: { text: Schema.String },
  CancelDraft: {},
  Send: {},
  Sent: { id: Schema.String },
  Resolve: { note: NoteSchema, resolved: Schema.Boolean },
  Decide: { note: NoteSchema, action: Schema.Literals(["accept", "reject", "withdraw"]) },
  Settled: { words: Schema.String, next: Schema.NullOr(NoteSchema) },
  ShowSource: { note: NoteSchema },
  Failed: { message: Schema.String },
  Clear: {},
  Expand: { id: Schema.String },
})
const cssId = (id: string) => `[data-note-id="${id}"]`
const ids = (n: Note) => (n.kind === "comment" ? [n.id] : n.ids)
const none = () => Component.noop
const failed = (message: string) => Message.Failed({ message })

export const ReviewRail = Html.component({
  name: "ReviewRail",
  props: Schema.Struct({
    studio: Studio,
    snap: Snap,
    notes: NotesSchema,
    names: NamesSchema,
    me: Schema.String,
    shown: Shown,
    draft: Schema.NullOr(Draft),
    /** Beside the pages, placed notes stand in the lane and the others behind a disclosure above it. */
    part: Schema.Literals(["placed", "loose", "all"]),
  }),
  model: Schema.Struct({ expanded: Schema.Array(Schema.String) }),
  message: Message,
  events: UiSchema.TaggedEnum({ Drafted: { draft: Schema.NullOr(Draft) }, ShowSource: { range: Place, id: Schema.String } }),
}).make({
  init: () => ({ expanded: [] }),
  update: {
    Activated: ($, { note, scroll }) => {
      const { studio, snap } = $.props
      const next = $.evolve({}).run(act("Activate", () => studio.reveal(rangeOf(note, snap), note.id), none, failed))
      return scroll ? next.run(showPassage(ids(note))) : next
    },
    Step: ($, { from, by }) => {
      const { studio, snap, notes, shown } = $.props
      const next = neighbour(visible(notes.placed, shown), from, by)
      return next
        ? $.evolve({}).run(
            act("Activate", () => studio.reveal(rangeOf(next, snap), next.id), none, failed),
            showPassage(ids(next)),
            focusOn(cssId(next.id)),
          )
        : $.model
    },
    StartReply: ($, { note, message, text }) =>
      $.evolve({})
        .emit({ _tag: "Drafted", draft: { id: note.id, text, message } })
        .run(focusOn("#note-draft")),
    Typed: ($, { text }) => ($.props.draft ? $.evolve({}).emit({ _tag: "Drafted", draft: { ...$.props.draft, text } }) : $.model),
    CancelDraft: ($) =>
      $.evolve({})
        .emit({ _tag: "Drafted", draft: null })
        .run(focusOn($.props.draft ? `${cssId($.props.draft.id)} [data-reply]|${cssId($.props.draft.id)}` : "h1")),
    Send: ($) => {
      const { studio, draft } = $.props
      if (!draft?.text.trim()) return $.model
      const { id, message, text } = draft
      return $.evolve({}).run(act("Reply", () => (message ? studio.edit(id, message, text) : studio.reply(id, text)), () => Message.Sent({ id }), failed))
    },
    Sent: ($, { id }) =>
      $.evolve({})
        .emit({ _tag: "Drafted", draft: null })
        .run(announce($.props.draft?.message ? "Comment changed." : "Reply added."), focusOn(`${cssId(id)} [data-reply]|${cssId(id)}`)),
    Resolve: ($, { note, resolved }) => {
      const { studio, notes, shown } = $.props
      const list = visible(notes.placed, shown)
      const next = resolved ? (neighbour(list, note.id) ?? neighbour(list, note.id, -1) ?? null) : note
      const left = notes.comments - (resolved ? 1 : -1)
      return $.evolve({}).run(
        act(
          "Resolve",
          () => {
            if (!studio.resolve(note.id, resolved)) throw Error("Only the person who started this comment, or an editor, can resolve it.")
          },
          () => Message.Settled({ words: `${resolved ? "Resolved" : "Reopened"}. ${left} open.`, next }),
          failed,
        ),
      )
    },
    Decide: ($, { note, action }) => {
      const { studio, notes, shown } = $.props
      const list = visible(notes.placed, shown)
      const next = neighbour(list, note.id) ?? neighbour(list, note.id, -1) ?? null
      const done = { accept: "Accepted", reject: "Rejected", withdraw: "Withdrawn" }[action]
      return $.evolve({}).run(
        act(
          "Decide",
          () => {
            if (!(action === "withdraw" ? studio.withdraw(note.id) : studio.decide(action, note.id))) throw Error("Someone else has decided on this edit.")
          },
          () => Message.Settled({ words: `${done}. ${plural(notes.edits - 1, "edit")} left.`, next }),
          failed,
        ),
      )
    },
    Settled: ($, { words, next }) => {
      const { studio } = $.props
      const step = $.evolve({}).run(announce(words))
      if (!next) return step.run(act("Clear", () => studio.deactivate(), none, failed), focusOn("#notes-heading"))
      return step.run(
        act(
          "Activate",
          () => {
            const now = studio.snapshot()
            studio.reveal(rangeOf(next, now), next.id)
          },
          none,
          failed,
        ),
        showPassage(ids(next)),
        focusOn(cssId(next.id) + "|#notes-heading"),
      )
    },
    ShowSource: ($, { note }) => $.evolve({}).emit({ _tag: "ShowSource", range: rangeOf(note, $.props.snap), id: note.id }),
    Failed: ($, { message }) => $.evolve({}).run(failure(message)),
    Clear: ($) => $.evolve({}).run(act("Clear", () => $.props.studio.deactivate(), none, failed)),
    Expand: ($, { id }) =>
      $.evolve({ expanded: $.model.expanded.includes(id) ? $.model.expanded.filter((e) => e !== id) : [...$.model.expanded, id] }),
  },
  view: (h, m) => {
    const { studio, snap, notes, names, me, shown, draft, part } = h.props
    const active = snap.activeId
    const placed = visible(notes.placed, shown)
    const current = placed.find((n) => holds(n, active)) ?? placed[0]
    const card = (note: Note, o: { quiet?: string } = {}) => {
      const isActive = holds(note, active)
      const own = note.author === me
      const tab = !!o.quiet || isActive || note === current
      const name = nameOf(names, note.author)
      const editing = draft?.id === note.id
      const where = note.place ? `, page ${note.place.page + 1}` : ""
      const small = (label: string, onPress: typeof Message.Type, more: { name?: string; variant?: "secondary" | "quiet" } = {}) =>
        button(h, { label, onPress, small: true, variant: more.variant ?? "quiet", ...(more.name ? { name: more.name } : {}) })
          .attr("tabindex", tab ? "0" : "-1")
      const edit = (msg: CommentNote["thread"]["messages"][number]) =>
        isActive &&
        msg.author === me &&
        studio.commentable &&
        small("Edit", Message.StartReply({ note, message: msg.id, text: msg.body }), { name: `Edit comment: ${firstWords(msg.body)}` })
      const opening = note.kind === "comment" ? note.thread.messages[0] : undefined
      const decisions =
        note.kind !== "comment"
          ? studio.editable
            ? [
                small("Accept", Message.Decide({ note, action: "accept" }), { name: decisionName("Accept", note), variant: "secondary" }),
                own
                  ? small("Withdraw", Message.Decide({ note, action: "withdraw" }), { name: decisionName("Withdraw", note), variant: "secondary" })
                  : small("Reject", Message.Decide({ note, action: "reject" }), { name: decisionName("Reject", note), variant: "secondary" }),
              ]
            : own && studio.commentable
              ? [small("Withdraw", Message.Decide({ note, action: "withdraw" }), { name: decisionName("Withdraw", note), variant: "secondary" })]
              : null
          : null
      const mayResolve = note.kind === "comment" && studio.commentable && (studio.editable || own)
      const label = note.kind === "comment" ? `${name}, comment` : `${editVerb[note.kind]}, by ${name}`
      return h.article
        .key(note.id)
        .attrs({
          id: `note-${note.id}`,
          "data-note-id": note.id,
          tabindex: tab ? "0" : "-1",
          "aria-current": isActive ? "true" : undefined,
          "aria-label": `${label}. ${firstWords(note.kind === "comment" ? cleanQuote(note.thread.quote) : visibleText(note.kind === "del" ? deleted(note) : inserted(note)), 12)}${where}${o.quiet ? ", " + o.quiet : ""}`,
        })
        .class(
          "note mb-2 rounded-note border bg-raised px-2.5 py-2.5 text-ink wide:px-3 contain-layout",
          isActive ? "border-accent shadow-float ring-1 ring-accent" : "border-line",
          o.quiet && !isActive && "bg-transparent text-ink-2",
        )
        .on("keydown", (k) => {
          if (k.editable || k.composing || k.ctrl || k.meta || k.alt) return undefined
          switch (k.key.toLowerCase()) {
            case "j":
              return Message.Step({ from: note.id, by: 1 })
            case "k":
              return Message.Step({ from: note.id, by: -1 })
            case "r":
              return note.kind === "comment" && studio.commentable ? Message.StartReply({ note, message: null, text: "" }) : undefined
            case "e":
              return mayResolve && note.kind === "comment" ? Message.Resolve({ note, resolved: !note.thread.resolved }) : undefined
            case "a":
              return note.kind !== "comment" && studio.editable ? Message.Decide({ note, action: "accept" }) : undefined
            case "x":
              return note.kind === "comment"
                ? undefined
                : own
                  ? Message.Decide({ note, action: "withdraw" })
                  : studio.editable
                    ? Message.Decide({ note, action: "reject" })
                    : undefined
            case "s":
              return Message.ShowSource({ note })
            case "escape":
              return Message.Clear()
          }
          return undefined
        })
        .children(
          h.div.on("click", Message.Activated({ note, scroll: true })).children(
          h.header.class("flex items-center gap-1.5").children(
            avatar(h, { name, letters: initials(name), color: colorOf(note.author) }),
            h.h3.class("min-w-0 flex-1 truncate font-bold").children(name),
            h.time.class("shrink-0 text-note text-ink-2").attrs({ datetime: new Date(note.time).toISOString(), title: fullDate(note.time) }).children(shortDate(note.time)),
          ),
          note.kind === "comment" ? quote(h, note.thread.quote, isActive) : editText(h, note),
          note.kind === "comment" &&
            note.thread.messages.map((msg, i) => {
              if (i > 0 && !isActive) return null
              const author = nameOf(names, msg.author)
              return h.div
                .key(msg.id)
                .class(i > 0 && "mt-2 border-t border-line pt-2")
                .children(
                  i > 0 &&
                    h.div.class("flex items-center gap-2 text-note").children(
                      h.p.class("min-w-0 flex-1").children(h.span.class("font-bold").children(author), h.span.class("text-ink-2").children(", " + shortDate(msg.time))),
                      edit(msg),
                    ),
                  h.p
                    .class("whitespace-pre-wrap break-words", !isActive && "line-clamp-4")
                    .children(msg.body, msg.edited && h.span.class("text-note text-ink-2").children(" (edited)")),
                )
            }),
          note.kind === "comment" && !isActive && note.thread.messages.length > 1 && h.p.class("text-note text-ink-2").children(plural(note.thread.messages.length - 1, "reply", "replies")),
          ),
          editing &&
            h.div.class("mt-2 flex flex-col gap-2").children(
              textArea(h, {
                id: "note-draft",
                label: draft.message ? "Your comment" : `Reply to ${name}`,
                hideLabel: true,
                value: draft.text,
                onUpdate: (text) => Message.Typed({ text }),
                onSubmit: Message.Send(),
                onCancel: Message.CancelDraft(),
              }),
              h.div.class("flex items-center justify-end gap-1.5").children(
                h.span.class("flex-1 text-note text-ink-2").children("Ctrl+Enter to post"),
                small("Cancel", Message.CancelDraft()),
                button(h, { label: draft.message ? "Save" : "Post reply", variant: "primary", small: true, onPress: Message.Send() }),
              ),
            ),
          !editing &&
            (isActive || decisions || o.quiet) &&
            h.div.class("mt-1.5 -ml-1 flex flex-wrap gap-1").children(
              decisions,
              isActive &&
                note.kind === "comment" &&
                studio.commentable &&
                !note.thread.resolved &&
                small("Reply", Message.StartReply({ note, message: null, text: "" }), { variant: "secondary" }).attr("data-reply", ""),
              opening && edit(opening),
              (isActive || o.quiet) &&
                mayResolve &&
                note.kind === "comment" &&
                small(note.thread.resolved ? "Reopen" : "Resolve", Message.Resolve({ note, resolved: !note.thread.resolved }), {
                  name: `${note.thread.resolved ? "Reopen" : "Resolve"}: ${firstWords(cleanQuote(note.thread.quote))}`,
                }),
              (isActive || o.quiet) && !(note.kind === "comment" && note.thread.removed) && small("Show source", Message.ShowSource({ note })),
              isActive && note.place && small("Back to passage", Message.Activated({ note, scroll: true })),
            ),
        )
    }
    const group = (id: string, title: string, hint: string, list: readonly Note[], quiet: string) => {
      const open = m.expanded.includes(id) || list.some((n) => holds(n, active))
      return (
        list.length > 0 &&
        h.section.key(id).class("mb-2").children(
          h.button
            .class("w-full rounded-control px-1 py-1 text-left text-note text-ink-2 underline underline-offset-2 hover:text-ink")
            .attrs({ type: "button", "aria-expanded": open ? "true" : "false" })
            .on("click", Message.Expand({ id }))
            .children(`${list.length} ${title}`),
          open && h.div(h.p.class("mb-2 px-1 text-note text-ink-2").children(hint), list.map((n) => card(n, { quiet }))),
        )
      )
    }
    const loose = [
      group("unplaced", "not on these pages", "In code without a visible result, in another manuscript, or left out in this view.", visible(notes.unplaced, shown), "not on a page"),
      group("removed", "on removed text", "The passage was deleted. The original quote stays.", shown.comments ? notes.removed : [], "text removed"),
      shown.resolved && group("resolved", "resolved", "Reopen a comment to discuss it again.", notes.resolved, "resolved"),
    ]
    const empty = !placed.length && !notes.unplaced.length && !notes.removed.length
    return h.div.class("contents").children(
      part !== "placed" && [
        ...loose,
        empty &&
          h.p
            .key("empty")
            .class("p-1 text-ink-2")
            .children(
              notes.resolved.length
                ? "Every comment is resolved."
                : studio.commentable
                  ? "No comments yet. Select text on the page, or switch to Text and choose Comment beside a paragraph."
                  : "No comments yet.",
            ),
      ],
      part !== "loose" && placed.map((n) => card(n)),
    )
  },
})
export const visible = <N extends Note>(list: readonly N[], shown: Shown) => list.filter((n) => (n.kind === "comment" ? shown.comments : shown.edits))

const quote = <M>(h: Html.H<M>, text: string, whole: boolean) =>
  h.blockquote
    .class("my-1 border-l-2 border-comment-line pl-2 font-paper text-quote italic break-words text-ink-2", !whole && "line-clamp-2")
    .children(cleanQuote(text) || "No text")
const editText = <M>(h: Html.H<M>, note: EditNote) =>
  h.p.class("my-1 break-words").children(
    h.span.class("text-ink-2").children(editVerb[note.kind] + " "),
    note.kind !== "ins" && h.del.class("bg-del-soft font-paper text-quote decoration-del whitespace-pre-wrap").children(visibleText(deleted(note))),
    note.kind === "replace" && h.span.class("text-ink-2").children(" with "),
    note.kind !== "del" && h.ins.class("bg-ins-soft font-paper text-quote decoration-ins decoration-2 whitespace-pre-wrap").children(visibleText(inserted(note))),
  )

/** The toolbar of the notes: what to show, and the decisions on all of them. */
export const railHeader = <M>(
  h: Html.H<M>,
  o: { notes: Notes; shown: Shown; canUndo: boolean; editable: boolean; onShown: (shown: Shown) => M; onPick: (value: string) => M; onClose?: M },
): View.Content<M, any> =>
  h.div.class("flex h-9.5 min-w-0 items-center gap-1 px-2 pointer-coarse:h-12").children(
    h.h2.id("notes-heading").class("sr-only").attr("tabindex", "-1").children("Notes"),
    toggle(h, { label: `Comments ${o.notes.comments}`, pressed: o.shown.comments, onToggle: (comments) => o.onShown({ ...o.shown, comments }) }),
    toggle(h, { label: `Edits ${o.notes.edits}`, pressed: o.shown.edits, onToggle: (edits) => o.onShown({ ...o.shown, edits }) }),
    h.span.class("flex-1"),
    o.canUndo && o.editable && iconButton(h, { icon: "undo", label: "Undo last decision", shortcut: "Alt+Shift+Z", onPress: o.onPick("undo") }),
    MenuButton(h, {
      key: "notes-menu",
      props: {
        label: "Notes menu",
        icon: "more",
        iconOnly: true,
        align: "end",
        items: [
          { value: "resolved", label: `Show resolved (${o.notes.resolved.length})`, on: o.shown.resolved },
          ...(o.editable
            ? [
                { value: "accept", label: "Accept all edits", line: true, disabled: !o.notes.edits },
                { value: "reject", label: "Reject all edits", disabled: !o.notes.edits },
                { value: "undo", label: "Undo last decision", hint: "Alt+Shift+Z", disabled: !o.canUndo },
              ]
            : []),
        ],
      },
      onEmit: { Picked: ({ value }) => o.onPick(value) },
    }),
    o.onClose !== undefined && iconButton(h, { icon: "close", label: "Close notes", onPress: o.onClose }),
  )
export const decideAll = <M>(h: Html.H<M>, o: { action: "accept" | "reject"; count: number; files: number; onConfirm: M; onClose: M }) =>
  confirm(h, {
    key: "decide-all",
    title: `${o.action === "accept" ? "Accept" : "Reject"} ${plural(o.count, "edit")}?`,
    text: `This decides every suggested edit in ${plural(o.files, "file")}, also in files that other manuscripts use. You can undo it once.`,
    action: o.action === "accept" ? "Accept all" : "Reject all",
    safe: o.action === "accept",
    onConfirm: o.onConfirm,
    onClose: o.onClose,
  })
