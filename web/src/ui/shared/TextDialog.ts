import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { button, dialog, textField } from "./controls"

const Message = UiSchema.TaggedEnum({ Typed: { value: Schema.String }, Submitted: {}, Close: {} })
/** Asks for one line of text: a name, a path. The caller checks and saves it. */
export const TextDialog = Html.component({
  name: "TextDialog",
  props: Schema.Struct({
    title: Schema.String,
    label: Schema.String,
    value: Schema.String,
    action: Schema.String,
    hint: Schema.optional(Schema.String),
    error: Schema.optional(Schema.NullOr(Schema.String)),
    busy: Schema.optional(Schema.Boolean),
    maxLength: Schema.optional(Schema.Number),
  }),
  model: Schema.Struct({ value: Schema.String, empty: Schema.Boolean }),
  message: Message,
  events: UiSchema.TaggedEnum({ Submitted: { value: Schema.String }, Closed: {} }),
}).make({
  init: ($) => ({ value: $.props.value, empty: false }),
  update: {
    Typed: ($, { value }) => $.evolve({ value, empty: false }),
    Submitted: ($) =>
      $.model.value.trim() ? $.evolve({}).emit({ _tag: "Submitted", value: $.model.value.trim() }) : $.evolve({ empty: true }),
    Close: ($) => $.evolve({}).emit({ _tag: "Closed" }),
  },
  view: (h, m) => {
    const p = h.props
    return dialog(h, {
      key: "text",
      title: p.title,
      width: "narrow",
      onClose: Message.Close(),
      body: [
        h.form.on("submit", Message.Submitted(), { preventDefault: true }).children(
          textField(h, {
            key: "text",
            label: p.label,
            value: m.value,
            hint: p.hint,
            error: m.empty ? "Enter a name." : p.error,
            ...(p.maxLength === undefined ? {} : { maxLength: p.maxLength }),
            onUpdate: (value) => Message.Typed({ value }),
          }),
        ),
      ],
      footer: [
        button(h, { label: "Cancel", onPress: Message.Close() }),
        button(h, { label: p.action, variant: "primary", onPress: Message.Submitted(), busy: p.busy ?? false }),
      ],
    })
  },
})
