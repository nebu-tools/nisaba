/** The source of one file, with its two controls: Format, and how the text looks. */
import { Schema } from "effect"
import { Component, Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Popover } from "effect/ui/kit"
import type { Location } from "../../workspace/locations"
import type { Prefs } from "../../workspace/prefs"
import type { StudioEvent, StudioSession } from "../../workspace/session"
import { act } from "../shared/act"
import { applyAppearance } from "../shared/appearance"
import { button, popup } from "../shared/controls"
import { plural } from "../shared/format"
import { announce, failure } from "../shared/notifications"
import { opaque } from "../shared/opaque"
import { editorPrefs, themePrefs } from "../shared/PrefsForm"
import { onCommand } from "./commands"
import type { Snapshot } from "./notes"
import { lineOf } from "./Problems"

const Message = UiSchema.TaggedEnum({
  Editor: { event: opaque<StudioEvent>("StudioEvent") },
  Format: {},
  Formatted: { changed: Schema.Boolean },
  Look: { open: Schema.Boolean },
  Prefs: { prefs: opaque<Prefs>("Prefs") },
  Back: {},
  Failed: { message: Schema.String },
})
/** Why the file cannot be formatted now, in the words of a tooltip. */
export function formatBlocked(studio: Pick<StudioSession, "read">, snap: Snapshot): string | undefined {
  const file = snap.files.find((f) => f.id === snap.fileId)
  if (!file) return "Open a file first."
  if (!/\.typ$/i.test(file.path)) return "Only Typst files can be formatted."
  if (snap.suggesting) return "Switch to Editing to format this file."
  const edits = snap.edits.filter((e) => e.parts.some((p) => p.fileId === file.id)).length
  if (edits) return `Accept or reject the ${plural(edits, "edit")} in this file first.`
  const error = snap.problems.find((p) => p.severity === "error" && p.path === file.path && p.start !== undefined)
  if (error) return `Fix the syntax error on line ${lineOf(studio.read(file.id) ?? "", error.start!)} first.`
  return snap.canFormat ? undefined : "This file cannot be formatted now."
}
export const EditorPane = Html.component({
  name: "EditorPane",
  props: Schema.Struct({
    studio: opaque<StudioSession>("Studio"),
    snap: opaque<Snapshot>("Snapshot"),
    /** "Show source" brought us here from a note; this leads back. */
    back: Schema.Boolean,
    bare: Schema.Boolean,
  }),
  model: Schema.Struct({ look: Schema.Boolean, formatting: Schema.Boolean }),
  message: Message,
  events: UiSchema.TaggedEnum({ Cursor: { range: opaque<Location>("Location"), line: Schema.Number, column: Schema.Number }, Back: {} }),
}).make({
  init: () => ({ look: false, formatting: false }),
  subscriptions: () => [onCommand({ format: Message.Format() })],
  update: {
    Editor: ($, { event }) => (event.type === "cursor" ? $.evolve({}).emit({ _tag: "Cursor", range: event.range, line: event.line, column: event.column }) : $.model),
    Format: ($) => {
      const { studio, snap } = $.props
      if (!studio.editable) return $.model
      const blocked = formatBlocked(studio, snap)
      if (blocked) return $.evolve({}).run(announce(blocked))
      return $.evolve({ formatting: true }).run(
        act("Format", () => studio.format(), (changed) => Message.Formatted({ changed }), (message) => Message.Failed({ message })),
      )
    },
    Formatted: ($, { changed }) => $.evolve({ formatting: false }).run(announce(changed ? "Formatted." : "Nothing to format.")),
    Look: ($, { open }) => $.evolve({ look: open }),
    Prefs: ($, { prefs }) =>
      $.evolve({}).run(
        act(
          "Configure",
          () => {
            $.props.studio.configure(prefs)
            applyAppearance(prefs)
          },
          () => Component.noop,
          (message) => Message.Failed({ message }),
        ),
      ),
    Back: ($) => $.evolve({}).emit({ _tag: "Back" }),
    Failed: ($, { message }) => $.evolve({ formatting: false }).run(failure(message)),
  },
  view: (h, m) => {
    const { studio, snap, back, bare } = h.props
    const file = snap.files.find((f) => f.id === snap.fileId)
    const path = file?.path ?? "No file open"
    const change = (prefs: Prefs) => Message.Prefs({ prefs })
    const look = Popover(h, {
      key: "look",
      props: { open: m.look, side: bare ? "top" : "bottom", align: "end", sideOffset: 4 },
      onEmit: { RequestedOpen: () => Message.Look({ open: true }), RequestedClose: () => Message.Look({ open: false }), Settled: () => undefined },
      view: (p) =>
        h.div.class("inline-flex").children(
          p
            .trigger({
              element: h.button
                .class("inline-flex size-7 items-center justify-center rounded-control font-paper text-ui hover:bg-sunken data-[popup-open]:bg-sunken pointer-coarse:size-11", bare && "border border-line bg-raised")
                .attrs({ "aria-label": "Aa, how the source looks", title: "How the source looks" }),
            })
            .children("Aa"),
          p.portal(h.div)?.children(
            p.positioner(h.div.class("m-0 overflow-visible border-0 bg-transparent p-0")).children(
              p.popup(h.div.class(popup, "flex w-80 max-w-[calc(100vw-1rem)] flex-col gap-2.5 p-3")).children(
                p.title(h.h3.class("font-bold")).children("How the source looks"),
                ...editorPrefs(h, snap.prefs, change),
                h.hr.class("border-line"),
                ...themePrefs(h, snap.prefs, change),
              ),
            ),
          ),
        ),
    })
    return h.div.class("source-pane relative flex h-full min-w-0 flex-col bg-surface", bare && "focus-measure").children(
      h.h2.id("source-heading").class("sr-only").children(`Source, ${path}`),
      !bare &&
        h.div
          .class("flex h-9.5 shrink-0 items-center gap-1.5 border-b border-line pr-2 pl-3 pointer-coarse:h-12")
          .children(
            h.p.class("min-w-0 flex-1 truncate font-source text-note").attr("title", path).children(path),
            back && button(h, { label: "Return to passage", icon: "back", small: true, variant: "secondary", onPress: Message.Back() }),
            studio.editable &&
              button(h, { label: "Format", small: true, variant: "quiet", shortcut: "Alt+Shift+F", busy: m.formatting, blocked: formatBlocked(studio, snap), onPress: Message.Format() }),
            look,
          ),
      h.div
        .key("editor")
        .class("min-h-0 flex-1 overflow-hidden")
        .onMount(studio.EditorMount({ revision: 0 }).pipe(Mount.map((event) => Message.Editor({ event })))),
      !file && h.p.class("absolute inset-x-0 top-24 px-6 text-center text-ink-2").children("Choose a file to see its source."),
      bare && h.div.class("absolute right-3 bottom-3 z-3").children(look),
    )
  },
})
