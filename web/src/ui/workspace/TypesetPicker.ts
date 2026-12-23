/** Which paper to show. The choice is one's own; making it the default for everyone is a second step. */
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { button, dialog } from "../shared/controls"
import { plural } from "../shared/format"
import { manuscriptLabels, rankManuscripts } from "../shared/manuscripts"
import { opaque } from "../shared/opaque"
import { Picker, search, type Entry } from "../shared/picker"
import type { Snapshot } from "./notes"

const Message = UiSchema.TaggedEnum({ Typed: { value: Schema.String }, Picked: { path: Schema.String }, Default: {}, Close: {} })
export function manuscripts(snap: Pick<Snapshot, "files" | "threads" | "entry">, entrypoint: string, recent: readonly string[]): Entry[] {
  const ranked = rankManuscripts(snap.files.map((f) => f.path))
  const labels = manuscriptLabels(ranked.map((r) => r.path))
  const notes = new Map<string, number>()
  for (const t of snap.threads) if (!t.resolved && t.filePath) notes.set(t.filePath, (notes.get(t.filePath) ?? 0) + 1)
  const row = (path: string, group: string): Entry => {
    const label = labels.get(path) ?? path
    const count = notes.get(path)
    return {
      value: path,
      label,
      group,
      detail: [label !== path && path, count && plural(count, "note")].filter(Boolean).join(", "),
      ...(path === entrypoint ? { tag: "Project default" } : path === snap.entry ? { tag: "Typeset now" } : {}),
    }
  }
  const known = new Set(ranked.map((r) => r.path))
  const first = recent.filter((p) => known.has(p))
  return [
    ...first.map((p) => row(p, "Recent")),
    ...ranked.filter((r) => r.rank < 3 && !first.includes(r.path)).map((r) => row(r.path, "Manuscripts")),
    ...ranked.filter((r) => r.rank === 3 && !first.includes(r.path)).map((r) => row(r.path, "Other Typst files")),
  ]
}
export const TypesetPicker = Html.component({
  name: "TypesetPicker",
  props: Schema.Struct({ snap: opaque<Snapshot>("Snapshot"), entrypoint: Schema.String, recent: Schema.Array(Schema.String), mayDefault: Schema.Boolean }),
  model: Schema.Struct({ text: Schema.String }),
  message: Message,
  events: UiSchema.TaggedEnum({ Picked: { path: Schema.String }, Default: {}, Closed: {} }),
}).make({
  init: () => ({ text: "" }),
  update: {
    Typed: ($, { value }) => $.evolve({ text: value }),
    Picked: ($, { path }) => $.evolve({}).emit({ _tag: "Picked", path }),
    Default: ($) => $.evolve({}).emit({ _tag: "Default" }),
    Close: ($) => $.evolve({}).emit({ _tag: "Closed" }),
  },
  view: (h, m) => {
    const { snap, entrypoint, recent, mayDefault } = h.props
    return dialog(h, {
      key: "typeset",
      title: "Typeset",
      width: "palette",
      bare: true,
      onClose: Message.Close(),
      body: [
        Picker(h, {
          key: "typeset-picker",
          props: {
            label: "Find a manuscript or a .typ file",
            placeholder: "Find a manuscript or a .typ file",
            text: m.text,
            entries: search(manuscripts(snap, entrypoint, recent), m.text, 200),
            empty: "No Typst file has these words in its path.",
          },
          onEmit: { Typed: ({ value }) => Message.Typed({ value }), Picked: ({ value }) => Message.Picked({ path: value }), Closed: () => Message.Close() },
        }),
      ],
      footer: [
        h.p.class("flex-1 text-note text-ink-2").children("Only changes what you see."),
        mayDefault &&
          button(h, {
            label: "Make project default",
            small: true,
            ...(snap.entry === entrypoint ? { blocked: "Everyone already starts with this one." } : {}),
            onPress: Message.Default(),
          }),
      ],
    })
  },
})
