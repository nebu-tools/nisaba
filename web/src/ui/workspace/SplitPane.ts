/** The line between two panes: dragged, or moved with the keyboard. */
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { clamp } from "./layout"

/** Dragging this far past the smallest width closes a pane that can close. */
const COLLAPSE = 60

const Message = UiSchema.TaggedEnum({
  Pressed: { pos: Schema.Number },
  Moved: { pos: Schema.Number },
  Released: {},
  Set: { value: Schema.Number },
  Toggled: {},
})
export const Divider = Html.component({
  name: "Divider",
  props: Schema.Struct({
    /** "Resize source and paper" */
    name: Schema.String,
    /** The pane whose size this is: "Source 45 percent". */
    pane: Schema.String,
    controls: Schema.String,
    value: Schema.Number,
    min: Schema.Number,
    max: Schema.Number,
    normal: Schema.Number,
    total: Schema.Number,
    orientation: Schema.optional(Schema.Literals(["vertical", "horizontal"])),
    /** The pane stands after the line, so moving right/down makes it smaller. */
    after: Schema.optional(Schema.Boolean),
    collapsible: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Struct({
    from: Schema.NullOr(Schema.Struct({ pos: Schema.Number, value: Schema.Number, current: Schema.Number, moved: Schema.Boolean })),
  }),
  message: Message,
  events: UiSchema.TaggedEnum({ Resized: { value: Schema.Number, done: Schema.Boolean }, Collapsed: {} }),
}).make({
  init: () => ({ from: null }),
  update: {
    Pressed: ($, { pos }) => $.evolve({ from: { pos, value: $.props.value, current: $.props.value, moved: false } }),
    Moved: ($, { pos }) => {
      const { from } = $.model
      if (!from) return $.model
      const { min, max, after, collapsible } = $.props
      const raw = from.value + (after ? from.pos - pos : pos - from.pos)
      if (collapsible && raw < min - COLLAPSE) return $.evolve({ from: null }).emit({ _tag: "Collapsed" })
      const value = clamp(raw, min, max)
      return $.evolve({ from: { ...from, current: value, moved: true } }).emit({ _tag: "Resized", value, done: false })
    },
    Released: ($) => {
      const { from } = $.model
      if (!from) return $.model
      if (!from.moved) return $.evolve({ from: null })
      return $.evolve({ from: null }).emit({ _tag: "Resized", value: from.current, done: true })
    },
    Set: ($, { value }) => $.evolve({}).emit({ _tag: "Resized", value: clamp(value, $.props.min, $.props.max), done: true }),
    Toggled: ($) => ($.props.collapsible ? $.evolve({}).emit({ _tag: "Collapsed" }) : $.evolve({}).emit({ _tag: "Resized", value: $.props.normal, done: true })),
  },
  view: (h, m) => {
    const p = h.props
    const horizontal = p.orientation === "horizontal"
    const percent = (n: number) => Math.round((100 * n) / Math.max(1, p.total))
    const step = p.total / 50
    return h.div
      .class(horizontal ? "divider-h" : "divider")
      .attrs({
        role: "separator",
        tabindex: "0",
        "aria-orientation": horizontal ? "horizontal" : "vertical",
        "aria-label": p.name,
        "aria-controls": p.controls,
        "aria-valuenow": String(percent(p.value)),
        "aria-valuemin": String(percent(p.min)),
        "aria-valuemax": String(percent(Math.max(p.min, p.max))),
        "aria-valuetext": `${p.pane} ${percent(p.value)} percent`,
        "data-dragging": m.from ? "" : undefined,
      })
      .on("pointerdown", (e) => (e.button === 0 ? Message.Pressed({ pos: horizontal ? e.y : e.x }) : undefined), { capturePointer: true, preventDefault: true })
      .on("pointermove", (e) => (m.from ? Message.Moved({ pos: horizontal ? e.y : e.x }) : undefined))
      .on("pointerup", Message.Released())
      .on("pointercancel", Message.Released())
      .on("dblclick", Message.Set({ value: p.normal }))
      .on(
        "keydown",
        (k) => {
          if (k.ctrl || k.meta || k.alt) return undefined
          const by = (k.shift ? 5 : 1) * step
          if (horizontal) {
            const larger = p.after ? "ArrowUp" : "ArrowDown"
            switch (k.key) {
              case "ArrowUp":
              case "ArrowDown":
                return Message.Set({ value: p.value + (k.key === larger ? by : -by) })
              case "Home":
                return Message.Set({ value: p.min })
              case "End":
                return Message.Set({ value: p.max })
              case "Enter":
                return Message.Toggled()
            }
            return undefined
          }
          const larger = p.after ? "ArrowLeft" : "ArrowRight"
          switch (k.key) {
            case "ArrowLeft":
            case "ArrowRight":
              return Message.Set({ value: p.value + (k.key === larger ? by : -by) })
            case "Home":
              return Message.Set({ value: p.min })
            case "End":
              return Message.Set({ value: p.max })
            case "Enter":
              return Message.Toggled()
          }
          return undefined
        },
        { preventDefault: true },
      )
  },
})
