/** The headings of the open file. In Text view they lead into the paper, otherwise into the source. */
import { Effect, Schema, Stream } from "effect"
import { Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import type { Results } from "../../compiler/protocol"
import type { Location } from "../../workspace/locations"
import type { StudioSession } from "../../workspace/session"
import { icon } from "../shared/icons"
import { opaque } from "../shared/opaque"
import type { Snapshot } from "./notes"

export type Heading = Results["ide-outline"][number]
const Headings = opaque<readonly Heading[]>("Headings")
const Message = UiSchema.TaggedEnum({ Read: { headings: Headings }, Toggled: {}, Picked: { heading: opaque<Heading>("Heading") } })
/** The heading a line belongs to. */
export const headingAt = (headings: readonly Heading[], line: number) => headings.filter((x) => x.line <= line).at(-1)

/** Reads the outline of a file again once its text has rested for a moment. */
export const outlineOf = <M>(studio: StudioSession, path: string, rev: number, tell: (headings: readonly Heading[]) => M) =>
  Subscription.make("outline", [path, rev], () =>
    Stream.fromEffect(
      Effect.sleep(300).pipe(
        Effect.andThen(Effect.promise(() => studio.outline(path).catch((): Heading[] => []))),
        Effect.map(tell),
      ),
    ),
  )
export const Outline = Html.component({
  name: "Outline",
  props: Schema.Struct({ studio: opaque<StudioSession>("Studio"), snap: opaque<Snapshot>("Snapshot"), line: Schema.Number }),
  model: Schema.Struct({ headings: Headings, open: Schema.Boolean }),
  message: Message,
  events: UiSchema.TaggedEnum({ Picked: { range: opaque<Location>("Location"), title: Schema.String } }),
}).make({
  init: () => ({ headings: [], open: true }),
  subscriptions: ({ props }) => {
    const file = props.snap.files.find((f) => f.id === props.snap.fileId)
    return file && /\.typ$/i.test(file.path) ? [outlineOf(props.studio, file.path, file.rev, (headings) => Message.Read({ headings }))] : []
  },
  update: {
    Read: ($, { headings }) => $.evolve({ headings }),
    Toggled: ($) => $.evolve({ open: !$.model.open }),
    Picked: ($, { heading }) => {
      const file = $.props.snap.files.find((f) => f.id === $.props.snap.fileId)
      if (!file) return $.model
      return $.evolve({}).emit({
        _tag: "Picked",
        title: heading.title,
        range: { fileId: file.id, fileRev: file.rev, from: heading.start_utf16, to: heading.start_utf16 },
      })
    },
  },
  view: (h, m) => {
    const file = h.props.snap.files.find((f) => f.id === h.props.snap.fileId)
    const typst = file && /\.typ$/i.test(file.path)
    const list = typst ? m.headings : []
    const here = headingAt(list, h.props.line)
    const top = Math.min(...list.map((x) => x.level))
    return h.section.class("flex max-h-[45%] shrink-0 flex-col border-t border-line").attr("aria-label", "Outline").children(
      h.h2.class("shrink-0").children(
        h.button
          .class("flex h-9 w-full items-center gap-1.5 px-2 font-bold hover:bg-sunken focus-visible:-outline-offset-2 pointer-coarse:h-11")
          .attrs({ type: "button", "aria-expanded": m.open ? "true" : "false" })
          .on("click", Message.Toggled())
          .children(icon(h, m.open ? "down" : "next"), "Outline"),
      ),
      m.open &&
        (list.length
          ? h.ul.class("overflow-y-auto pb-2").children(
              list.map((x, i) =>
                h.li.key(`${i}`).children(
                  h.button
                    .class("block w-full truncate py-1 pr-2 text-left hover:bg-sunken focus-visible:-outline-offset-2 pointer-coarse:py-3", x === here && "font-bold")
                    .style({ paddingInlineStart: `${12 + (x.level - top) * 14}px` })
                    .attrs({ type: "button", "aria-current": x === here ? "location" : undefined, title: x.title })
                    .on("click", Message.Picked({ heading: x }))
                    .children(x.title || "Untitled"),
                ),
              ),
            )
          : h.p.class("px-3 pb-3 text-note text-ink-2").children("The headings of the paper show up here. A line that starts with = makes one.")),
    )
  },
})
