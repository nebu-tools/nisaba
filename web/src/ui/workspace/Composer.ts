/** Writing a comment or a suggested edit: on a selection, on a block of text, or on what is selected in the source. */
import { Schema } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { Location } from "../../workspace/locations"
import { button, errorLine, SelectField, textArea } from "../shared/controls"
import { opaque } from "../shared/opaque"
import type { Passage } from "./reading"

export const Composer = Schema.Struct({
  kind: Schema.Literals(["comment", "edit"]),
  text: Schema.String,
  quote: Schema.String,
  /** Where the passage stands now, however the text around it changed since. */
  held: opaque<() => Location | undefined>("Held"),
  /** On the pages, below the selection. */
  at: Schema.NullOr(Schema.Struct({ x: Schema.Number, y: Schema.Number })),
  /** In Text view, under this block. */
  block: Schema.NullOr(Schema.String),
  passages: opaque<readonly Passage[]>("Passages"),
  passage: Schema.Number,
  open: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
})
export type Composer = typeof Composer.Type

export const composerView = <M>(
  h: Html.H<M>,
  c: Composer,
  on: { typed: (text: string) => M; passage: (index: number) => M; post: M; cancel: M; busy: boolean },
): View.Content<M, any> => {
  const edit = c.kind === "edit"
  return h.div
    .class("flex flex-col gap-2 rounded-note border border-line-strong bg-raised p-3 font-ui text-ui text-ink shadow-float")
    .attrs({ role: "dialog", "aria-label": edit ? "Suggest an edit" : "New comment" })
    .children(
      c.passages.length > 1 &&
        SelectField(h, {
          key: "passage",
          props: { label: "Comment on", value: String(c.passage), items: c.passages.map((p, i) => ({ value: String(i), label: p.label })) },
          onEmit: { Picked: ({ value }) => on.passage(Number(value)) },
        }),
      h.blockquote
        .id("composer-quote")
        .class("line-clamp-3 border-l-2 border-comment-line pl-2 text-ink-2 break-words", edit ? "font-source text-source" : "font-paper text-quote italic")
        .children(c.quote),
      textArea(h, {
        id: "composer-text",
        label: edit ? "Suggested text" : "Comment",
        hideLabel: !edit,
        value: c.text,
        source: edit,
        describedBy: "composer-quote",
        onUpdate: on.typed,
        onSubmit: on.post,
        onCancel: on.cancel,
      }),
      c.error && errorLine(h, c.error),
      h.div
        .class("flex items-center justify-end gap-1.5")
        .children(
          h.span.class("flex-1 text-note text-ink-2").children("Ctrl+Enter to post"),
          button(h, { label: "Cancel", small: true, variant: "quiet", onPress: on.cancel }),
          button(h, { label: edit ? "Suggest edit" : "Comment", small: true, variant: "primary", busy: on.busy, onPress: on.post }),
        ),
    )
}
/** What can be done with a selection on the page. It takes no focus. */
export const selectionBar = <M>(
  h: Html.H<M>,
  o: { error: string | null; commentable: boolean; onComment: M; onEdit: M; onSource: M; onClose: M },
): View.Content<M, any> =>
  h.div
    .class("flex items-center gap-0.5 rounded-note border border-line bg-raised p-1 font-ui text-ui text-ink shadow-float")
    .attrs({ "data-selection-bar": "", role: "group", "aria-label": "Selected text" })
    .on("mousedown", () => undefined, { preventDefault: "always" })
    .children(
      ...(o.error
        ? [h.p.class("px-2 py-1").children(o.error)]
        : [
            o.commentable && button(h, { label: "Comment", icon: "comment", small: true, variant: "quiet", shortcut: "Alt+Shift+C", onPress: o.onComment }),
            o.commentable && button(h, { label: "Suggest edit", icon: "edit", small: true, variant: "quiet", onPress: o.onEdit }),
            button(h, { label: "Show source", icon: "source", small: true, variant: "quiet", onPress: o.onSource }),
          ]),
    )
