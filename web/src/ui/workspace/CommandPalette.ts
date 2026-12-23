/** One field for everything: `>` commands, `@` headings, `#` notes, and files. */
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import type { Location } from "../../workspace/locations"
import type { StudioSession } from "../../workspace/session"
import { dialog } from "../shared/controls"
import { firstWords, visibleText } from "../shared/format"
import { opaque } from "../shared/opaque"
import { Picker, search, type Entry } from "../shared/picker"
import { commands, keyLabel, type CommandId } from "./commands"
import { deleted, editVerb, inserted, type Notes, type Snapshot } from "./notes"
import { outlineOf, type Heading } from "./Outline"
import { nameOf, NamesSchema } from "./ReviewRail"

const Headings = opaque<readonly Heading[]>("Headings")
const Message = UiSchema.TaggedEnum({
  Typed: { value: Schema.String },
  Picked: { value: Schema.String },
  Read: { headings: Headings },
  Close: {},
})
/** Commands a person can use now. */
export function commandEntries(o: { editable: boolean; commentable: boolean; owner: boolean; guest: boolean }): Entry[] {
  return commands
    .filter((c) => !c.hidden)
    .filter((c) => (c.needs === "edit" ? o.editable : c.needs === "comment" ? o.commentable : c.needs === "own" ? o.owner : true))
    .filter((c) => !(o.guest && (c.id === "share" || c.id === "leave")))
    .map((c) => ({ value: "command:" + c.id, label: c.label, group: c.group, ...(c.keys ? { hint: keyLabel(c.keys) } : {}) }))
}
/** The prefix narrows the list; without one, files and commands answer together. */
export function narrow(text: string) {
  const kind = ({ ">": "command", "@": "heading", "#": "note" } as const)[text[0] as ">" | "@" | "#"]
  return { kind, text: kind ? text.slice(1).trim() : text.trim() }
}
export const CommandPalette = Html.component({
  name: "CommandPalette",
  props: Schema.Struct({
    studio: opaque<StudioSession>("Studio"),
    snap: opaque<Snapshot>("Snapshot"),
    notes: opaque<Notes>("Notes"),
    names: NamesSchema,
    guest: Schema.Boolean,
    /** Mod+P asks for files only. */
    filesOnly: Schema.Boolean,
  }),
  model: Schema.Struct({ text: Schema.String, headings: Headings }),
  message: Message,
  events: UiSchema.TaggedEnum({
    Command: { id: opaque<CommandId>("CommandId") },
    OpenFile: { id: Schema.String },
    Heading: { range: opaque<Location>("Location") },
    Note: { id: Schema.String },
    Closed: {},
  }),
}).make({
  init: () => ({ text: "", headings: [] }),
  subscriptions: ({ props }) => {
    const file = props.snap.files.find((f) => f.id === props.snap.fileId)
    return file && !props.filesOnly && /\.typ$/i.test(file.path) ? [outlineOf(props.studio, file.path, file.rev, (headings) => Message.Read({ headings }))] : []
  },
  update: {
    Typed: ($, { value }) => $.evolve({ text: value }),
    Read: ($, { headings }) => $.evolve({ headings }),
    Close: ($) => $.evolve({}).emit({ _tag: "Closed" }),
    Picked: ($, { value }) => {
      const cut = value.indexOf(":")
      const kind = value.slice(0, cut),
        id = value.slice(cut + 1)
      const next = $.evolve({})
      if (kind === "command") return next.emit({ _tag: "Command", id: id as CommandId })
      if (kind === "file") return next.emit({ _tag: "OpenFile", id })
      if (kind === "note") return next.emit({ _tag: "Note", id })
      const heading = $.model.headings[Number(id)]
      const file = $.props.snap.files.find((f) => f.id === $.props.snap.fileId)
      if (!heading || !file) return $.model
      return next.emit({ _tag: "Heading", range: { fileId: file.id, fileRev: file.rev, from: heading.start_utf16, to: heading.start_utf16 } })
    },
  },
  view: (h, m) => {
    const { studio, snap, notes, names, guest, filesOnly } = h.props
    const { kind, text } = filesOnly ? { kind: undefined, text: m.text } : narrow(m.text)
    const files: Entry[] = snap.files
      .filter((f) => f.text)
      .map((f) => ({ value: "file:" + f.id, label: f.path.split("/").at(-1)!, group: "Files", detail: f.path.includes("/") ? f.path : "", ...(f.id === snap.fileId ? { tag: "Open" } : {}) }))
    const orders: Entry[] = commandEntries({ editable: studio.editable, commentable: studio.commentable, owner: snap.role === "owner", guest })
    const headings: Entry[] = m.headings.map((x, i) => ({ value: "heading:" + i, label: x.title || "Untitled", group: "Headings", detail: `line ${x.line}` }))
    const list: Entry[] = [...notes.placed, ...notes.unplaced].map((n) => ({
      value: "note:" + n.id,
      label: n.kind === "comment" ? firstWords(n.thread.messages[0]?.body ?? "", 10) : `${editVerb[n.kind]} ${firstWords(visibleText(n.kind === "del" ? deleted(n) : inserted(n)), 8)}`,
      group: "Notes",
      detail: nameOf(names, n.author) + (n.place ? `, page ${n.place.page + 1}` : ""),
    }))
    const pool = filesOnly ? files : kind === "command" ? orders : kind === "heading" ? headings : kind === "note" ? list : text ? [...files, ...orders, ...headings, ...list] : [...files.slice(0, 5), ...orders]
    const label = filesOnly ? "Go to file" : "Search files and commands"
    return dialog(h, {
      key: "palette",
      title: filesOnly ? "Go to file" : "Command palette",
      width: "palette",
      bare: true,
      onClose: Message.Close(),
      body: [
        Picker(h, {
          key: "palette-picker",
          props: {
            label,
            placeholder: filesOnly ? "Go to file" : "Files and commands. > commands, @ headings, # notes",
            text: m.text,
            entries: search(pool, text),
            empty: kind === "note" ? "No open note has these words." : kind === "heading" ? "No heading in this file has these words." : "Nothing has these words.",
          },
          onEmit: { Typed: ({ value }) => Message.Typed({ value }), Picked: ({ value }) => Message.Picked({ value }), Closed: () => Message.Close() },
        }),
      ],
    })
  },
})
