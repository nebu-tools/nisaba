/** A search field over a list that is always open: the look of the palette and of the manuscript picker. */
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Combobox } from "effect/ui/kit"
import { tag } from "./controls"

export const Entry = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  group: Schema.String,
  detail: Schema.optional(Schema.String),
  hint: Schema.optional(Schema.String),
  tag: Schema.optional(Schema.String),
})
export type Entry = typeof Entry.Type
const Message = UiSchema.TaggedEnum({ Typed: { value: Schema.String }, Picked: { value: Schema.String }, Close: {} })
/** Every word has to occur; a start of the name comes before a start of a word, and that before the rest. */
export function search(entries: readonly Entry[], text: string, limit = 60): Entry[] {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return entries.slice(0, limit)
  const score = (e: Entry) => {
    const label = e.label.toLowerCase()
    const all = `${label} ${e.detail?.toLowerCase() ?? ""}`
    if (!words.every((w) => all.includes(w))) return -1
    const first = words[0]!
    return label.startsWith(first) ? 3 : new RegExp(`[\\s/._-]${first.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "u").test(label) ? 2 : label.includes(first) ? 1 : 0
  }
  const scored = entries.map((e, i) => ({ e, i, s: score(e) })).filter((x) => x.s >= 0)
  const best = new Map<string, number>()
  for (const x of scored) best.set(x.e.group, Math.max(best.get(x.e.group) ?? 0, x.s))
  return scored
    .sort((a, b) => best.get(b.e.group)! - best.get(a.e.group)! || a.e.group.localeCompare(b.e.group) || b.s - a.s || a.i - b.i)
    .slice(0, limit)
    .map((x) => x.e)
}
export const Picker = Html.component({
  name: "Picker",
  props: Schema.Struct({
    label: Schema.String,
    placeholder: Schema.String,
    text: Schema.String,
    entries: Schema.Array(Entry),
    empty: Schema.String,
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: Message,
  events: UiSchema.TaggedEnum({ Typed: { value: Schema.String }, Picked: { value: Schema.String }, Closed: {} }),
}).make({
  init: () => ({ open: true }),
  update: {
    Typed: ($, { value }) => $.evolve({}).emit({ _tag: "Typed", value }),
    Picked: ($, { value }) => $.evolve({}).emit({ _tag: "Picked", value }),
    Close: ($) => $.evolve({}).emit({ _tag: "Closed" }),
  },
  view: (h) => {
    const { entries, label, placeholder, text, empty } = h.props
    return Combobox(h, {
      key: "picker",
      props: {
        open: true,
        inline: true,
        filter: "none",
        autoHighlight: true,
        inputValue: text,
        value: null,
        items: entries.map((e) => ({ value: e.value, label: e.label, group: e.group })),
      },
      onEmit: {
        RequestedInputValue: ({ inputValue, reason }) => (reason === "input-change" || reason === "input-clear" ? Message.Typed({ value: inputValue }) : undefined),
        Picked: ({ value }) => (typeof value === "string" ? Message.Picked({ value }) : undefined),
        RequestedClose: ({ reason }) => (reason === "escape-key" ? Message.Close() : undefined),
        RequestedOpen: () => undefined,
        Highlighted: () => undefined,
        Settled: () => undefined,
      },
      view: (c) =>
        h.div.class("flex min-h-0 flex-col").children(
          c
            .input(h.input.class("h-11 w-full border-b border-line bg-transparent px-4 text-ink outline-none placeholder:text-ink-3"))
            .attrs({ "aria-label": label, placeholder, "data-field": "picker", autocomplete: "off", spellcheck: "false" }),
          c
            .list(h.div.class("max-h-[min(26rem,60vh)] overflow-y-auto p-1 empty:hidden"))
            .attr("aria-label", label)
            .children(
              c.groups.map((g) =>
                c.group({ element: h.div.key(g.key!), group: g.key! }).children(
                  c.groupLabel({ element: h.div.class("px-3 pt-2 pb-1 text-note font-bold text-ink-2"), group: g.key! }).children(g.key!),
                  g.items.map((i) => {
                    const e = entries.find((e) => e.value === i.value)!
                    return c
                      .item({
                        element: h.div.class("flex min-h-8.5 cursor-default items-center gap-3 rounded-control px-3 data-[highlighted]:bg-accent-soft pointer-coarse:min-h-11"),
                        value: i.value,
                      })
                      .children(
                        h.span.class("min-w-0 truncate").children(e.label),
                        e.tag && tag(h, e.tag),
                        h.span.class("min-w-0 flex-1 truncate text-right text-note text-ink-2").children(e.detail ?? ""),
                        e.hint && h.kbd.class("shrink-0 font-ui text-note text-ink-2").children(e.hint),
                      )
                  }),
                ),
              ),
            ),
          c.empty(h.div.class("p-4 text-ink-2 empty:hidden")).children(entries.length ? "" : empty),
        ),
    })
  },
})
