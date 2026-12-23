/** Where the cursor stands, as text that can be read line by line. */
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import type { Location } from "../../workspace/locations"
import type { StudioSession } from "../../workspace/session"
import { button, dialog } from "../shared/controls"
import { firstWords, visibleText } from "../shared/format"
import { opaque } from "../shared/opaque"
import { deleted, inserted, rangeOf, type Notes, type Snapshot } from "./notes"
import { headingAt, outlineOf, type Heading } from "./Outline"
import { nameOf, NamesSchema } from "./ReviewRail"

const Headings = opaque<readonly Heading[]>("Headings")
export const Cursor = Schema.Struct({ range: opaque<Location>("Location"), line: Schema.Number, column: Schema.Number })
const Message = UiSchema.TaggedEnum({ Read: { headings: Headings }, Note: { id: Schema.String }, Close: {} })
export const WhereAmI = Html.component({
  name: "WhereAmI",
  props: Schema.Struct({
    studio: opaque<StudioSession>("Studio"),
    snap: opaque<Snapshot>("Snapshot"),
    notes: opaque<Notes>("Notes"),
    names: NamesSchema,
    cursor: Schema.NullOr(Cursor),
    paper: Schema.String,
  }),
  model: Schema.Struct({ headings: Headings }),
  message: Message,
  events: UiSchema.TaggedEnum({ Note: { id: Schema.String }, Closed: {} }),
}).make({
  init: () => ({ headings: [] }),
  subscriptions: ({ props }) => {
    const file = props.snap.files.find((f) => f.id === props.snap.fileId)
    return file && /\.typ$/i.test(file.path) ? [outlineOf(props.studio, file.path, file.rev, (headings) => Message.Read({ headings }))] : []
  },
  update: {
    Read: ($, { headings }) => $.evolve({ headings }),
    Note: ($, { id }) => $.evolve({}).emit({ _tag: "Note", id }),
    Close: ($) => $.evolve({}).emit({ _tag: "Closed" }),
  },
  view: (h, m) => {
    const { studio, snap, notes, names, cursor, paper } = h.props
    const file = snap.files.find((f) => f.id === snap.fileId)
    const page = studio.paper
    const heading = cursor && headingAt(m.headings, cursor.line)
    const here = cursor
      ? [...notes.placed, ...notes.unplaced].filter((n) => {
          const r = rangeOf(n, snap)
          return r.fileId === cursor.range.fileId && r.from <= cursor.range.from && r.to >= cursor.range.to
        })
      : []
    const problems = cursor ? snap.problems.filter((p) => p.path === file?.path && p.start !== undefined && p.start <= cursor.range.to && (p.end ?? p.start) >= cursor.range.from) : []
    const row = (label: string, value: string) => [h.dt.class("text-ink-2").children(label), h.dd.class("min-w-0 break-words").children(value)]
    return dialog(h, {
      key: "where",
      title: "Where am I",
      width: "narrow",
      onClose: Message.Close(),
      body: [
        h.dl.class("grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5").attr("tabindex", "0").children(
          ...row("Source", file ? (cursor ? `${file.path}, line ${cursor.line}, column ${cursor.column}` : file.path) : "No file open"),
          ...(heading ? row("Heading", heading.title) : []),
          ...row("Paper", page.count ? `${paper}, page ${page.page + 1} of ${page.count}` : paper),
          ...row("Your typing", studio.commentable ? (snap.suggesting ? "Becomes a suggestion" : "Changes the text") : "You can only read"),
          ...problems.flatMap((p) => row(p.severity === "error" ? "Error" : "Warning", p.message)),
        ),
        here.length > 0 &&
          h.div.class("mt-4 flex flex-col items-start gap-1.5").children(
            h.h3.class("font-bold").children("Marks here"),
            here.map((n) =>
              button(h, {
                label:
                  n.kind === "comment"
                    ? `Comment by ${nameOf(names, n.author)}`
                    : `Suggested ${n.kind === "del" ? "deletion" : n.kind === "ins" ? "insertion" : "replacement"} by ${nameOf(names, n.author)}: ${firstWords(visibleText(n.kind === "del" ? deleted(n) : inserted(n)), 5)}`,
                onPress: Message.Note({ id: n.id }),
              }),
            ),
          ),
      ],
    })
  },
})
