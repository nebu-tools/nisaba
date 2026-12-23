/** What to export, with a picture of the result. The workspace runs it, so the dialog may be closed. */
import { Schema } from "effect"
import { UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import type { View as TextView } from "../../api/api.gen"
import { exportName, type ExportOptions } from "../../workspace/export"
import type { ExportFormat } from "../../workspace/prefs"
import { button, checkbox, choices, dialog, errorLine, SelectField } from "../shared/controls"
import { clock, plural } from "../shared/format"
import { opaque } from "../shared/opaque"
import { views } from "./DeskToolbar"
import type { Notes, Snapshot } from "./notes"
import { errorsOf } from "./Problems"

const Format = Schema.Literals(["pdf", "pdf-a", "annotated", "reviewed", "archive"])
const Message = UiSchema.TaggedEnum({
  Format: { format: Format },
  View: { view: Schema.Literals(["written", "applied", "original"]) },
  Set: { key: Schema.Literals(["open", "resolved", "edits", "annotations", "history"]), on: Schema.Boolean },
  Run: {},
  Errors: {},
  Close: {},
})
export const formats: readonly { value: ExportFormat; label: string; hint: string; action: string }[] = [
  { value: "pdf", label: "PDF", hint: "The paper, nothing added.", action: "Export PDF" },
  { value: "pdf-a", label: "PDF for archiving", hint: "PDF/A-2b, for repositories.", action: "Export PDF for archiving" },
  { value: "annotated", label: "PDF with comments", hint: "Comments open in a PDF reader.", action: "Export PDF with comments" },
  { value: "reviewed", label: "Reviewed PDF", hint: "Marks on the pages, every comment listed at the end.", action: "Export reviewed PDF" },
  { value: "archive", label: "Project archive", hint: "All files, comments and history as a .zip.", action: "Export project archive" },
]
const isReview = (f: ExportFormat) => f === "annotated" || f === "reviewed"
/** The two review formats start from the text as written; the plain ones from what is on screen. */
export const startView = (format: ExportFormat, shown: TextView): TextView => (isReview(format) ? "written" : shown)

/** What a person should know before exporting, in full sentences. */
export function exportNotes(format: ExportFormat, view: TextView, notes: Pick<Notes, "comments" | "edits" | "unplaced" | "removed">): string[] {
  const { comments, edits } = notes
  const out: string[] = []
  if ((format === "pdf" || format === "pdf-a") && edits > 0)
    out.push(
      `${plural(edits, "suggested edit")} ${edits === 1 ? "is" : "are"} ${view === "applied" ? "included as if accepted" : view === "original" ? "left out" : "included in the text, deletions too"}.`,
    )
  if (format === "annotated" && edits > 0) out.push("Suggested edits are not included. Use Reviewed PDF to show them.")
  if (isReview(format)) {
    if (!comments && !edits) out.push("This manuscript has no open comments or edits. The file will look like the plain PDF.")
    const lost = notes.unplaced.filter((n) => n.kind === "comment").length + notes.removed.length
    if (lost) out.push(`${plural(lost, "comment has", "comments have")} no place on a page. ${format === "reviewed" ? "They are listed at the end." : "They are left out."}`)
  }
  return out
}
const line = <M>(h: Html.H<M>, width: string, mark?: "comment" | "ins" | "del") =>
  h.span
    .class("block h-1.5 rounded-mark", mark ? { comment: "bg-active", ins: "bg-ins", del: "bg-del" }[mark] : "bg-line")
    .style({ width })
/** The first page as this format draws it, in little. */
const sample = <M>(h: Html.H<M>, format: ExportFormat, o: { open: boolean; edits: boolean }): View.Content<M, any> => {
  const sheet = (title: string, ...lines: View.Content<M, any>[]) =>
    h.div.class("flex flex-col items-center gap-1.5").children(
      h.div.class("page flex h-36 w-26 flex-col gap-2 bg-raised p-3").style({ margin: "0" }).children(...lines),
      h.span.class("text-note text-ink-2").children(title),
    )
  if (format === "archive")
    return h.div.class("flex flex-col gap-1.5 font-source text-note").children(...["main.typ", "references.bib", "figures/", "comments and edits", "history"].map((t) => h.span.key(t).class("rounded-mark bg-raised px-2 py-0.5").children(t)))
  const review = format === "reviewed"
  const comment = isReview(format) && o.open
  return h.div.class("flex gap-4").children(
    sheet(
      "Page 1",
      line(h, "70%"),
      line(h, "100%"),
      h.span.class("flex items-center gap-1").children(line(h, "3rem", comment ? "comment" : undefined), review && comment && h.span.class("rounded-mark bg-comment px-1 text-[0.5rem] leading-3 text-surface").children("1"), format === "annotated" && comment && h.span.class("size-2 rounded-mark bg-comment-line")),
      line(h, "90%"),
      line(h, "45%", review && o.edits ? "ins" : undefined),
      line(h, "60%", review && o.edits ? "del" : undefined),
      line(h, "100%"),
    ),
    review && sheet("Added at the end", line(h, "80%"), h.span.class("flex items-center gap-1").children(h.span.class("rounded-mark bg-comment px-1 text-[0.5rem] leading-3 text-surface").children("1"), line(h, "3rem")), line(h, "90%"), line(h, "50%", o.edits ? "ins" : undefined), line(h, "75%")),
  )
}
export const ExportModal = Html.component({
  name: "ExportModal",
  props: Schema.Struct({
    snap: opaque<Snapshot>("Snapshot"),
    notes: opaque<Notes>("Notes"),
    project: Schema.String,
    label: Schema.String,
    busy: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  model: Schema.Struct({
    format: Format,
    view: Schema.Literals(["written", "applied", "original"]),
    open: Schema.Boolean,
    resolved: Schema.Boolean,
    edits: Schema.Boolean,
    annotations: Schema.Boolean,
    history: Schema.Boolean,
  }),
  message: Message,
  events: UiSchema.TaggedEnum({ Run: { options: opaque<ExportOptions>("ExportOptions") }, Errors: {}, Closed: {} }),
}).make({
  init: ($) => {
    const { snap } = $.props
    const format = snap.prefs.lastExportFormat
    return { format, view: startView(format, snap.view), open: true, resolved: false, edits: true, annotations: true, history: true }
  },
  update: {
    Format: ($, { format }) => $.evolve({ format, view: startView(format, $.props.snap.view) }),
    View: ($, { view }) => $.evolve({ view }),
    Set: ($, { key, on }) => $.evolve({ [key]: on }),
    Run: ($) => {
      const { format, view, open, resolved, edits, annotations, history } = $.model
      return $.evolve({}).emit({ _tag: "Run", options: { format, view, open, resolved, edits, annotations, history } })
    },
    Errors: ($) => $.evolve({}).emit({ _tag: "Errors" }),
    Close: ($) => $.evolve({}).emit({ _tag: "Closed" }),
  },
  view: (h, m) => {
    const { snap, notes, project, label, busy, error } = h.props
    const chosen = formats.find((f) => f.value === m.format)!
    const errors = m.format === "archive" || m.view !== snap.view ? 0 : errorsOf(snap)
    const unsaved = snap.status.changes !== "saved"
    const set = (key: "open" | "resolved" | "edits" | "annotations" | "history", text: string) =>
      checkbox(h, { label: text, checked: m[key], onChange: (on) => Message.Set({ key, on }) })
    return dialog(h, {
      key: "export",
      title: `Export ${label}`,
      width: "wide",
      onClose: Message.Close(),
      body: [
        h.div.class("grid gap-6 tablet:grid-cols-2").children(
          choices(h, { key: "format", label: "Format", value: m.format, items: formats, onPick: (format) => Message.Format({ format }) }),
          h.div.class("flex min-w-0 flex-col gap-3").children(
            h.div.class("flex min-h-48 items-center justify-center rounded-control bg-desk p-4").attrs({ role: "img", "aria-label": `Sample: ${chosen.label}. ${chosen.hint}` }).children(sample(h, m.format, m)),
            m.format !== "archive" &&
              SelectField(h, {
                key: "text-shown",
                props: { label: "Text shown", value: m.view, items: views },
                onEmit: { Picked: ({ value }) => Message.View({ view: value as TextView }) },
              }),
            h.div.children(
              isReview(m.format) && [set("open", `Open comments (${notes.comments})`), set("resolved", `Resolved comments (${notes.resolved.length})`)],
              m.format === "reviewed" && [set("edits", `Suggested edits (${notes.edits})`), set("annotations", "Also add comments for PDF readers")],
              m.format === "archive" && set("history", "Include the history"),
            ),
            ...exportNotes(m.format, m.view, notes).map((t) => h.p.key(t).class("text-note text-ink-2").children(t)),
            h.p.class("font-source text-note wrap-anywhere").children(exportName(project, snap.entry, m.format)),
          ),
        ),
        errors > 0 && h.div.class("mt-3").children(errorLine(h, `The paper has ${plural(errors, "error")}, so Nisaba cannot export it.`)),
        error && !errors && h.div.class("mt-3").children(errorLine(h, error)),
      ],
      footer: [
        h.p
          .class("flex-1 text-note text-ink-2")
          .attr("role", "status")
          .children(busy ? (unsaved ? "Waiting for your last changes to save." : "Making the file. You can close this; the download starts by itself.") : `Includes everything up to ${clock(Date.now())}.`),
        errors > 0 && button(h, { label: "Show errors", onPress: Message.Errors() }),
        button(h, { label: "Cancel", onPress: Message.Close() }),
        button(h, { label: chosen.action, variant: "primary", busy, disabled: errors > 0, onPress: Message.Run() }),
      ],
    })
  },
})
