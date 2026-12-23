/** Saved versions of the project: what changed since each one, and the way back to it. */
import { Schema } from "effect"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import type { Checkpoint, CheckpointDetail } from "../../api/api.gen"
import { button, confirm, dialog, errorLine, iconButton, segmented, waiting } from "../shared/controls"
import { diffView } from "../shared/diffView"
import { focusOn } from "../shared/dom"
import { checkpointKind, clock, dayHeading, fullDate, plural } from "../shared/format"
import { announce, toast } from "../shared/notifications"
import { opaque } from "../shared/opaque"
import { Problem, request } from "../shared/request"
import { TextDialog } from "../shared/TextDialog"

const List = opaque<readonly Checkpoint[]>("Checkpoints")
const Detail = opaque<CheckpointDetail>("CheckpointDetail")
const Message = UiSchema.TaggedEnum({
  Loaded: { list: List },
  Failed: { problem: Problem },
  Select: { id: Schema.String },
  Read: { detail: Detail },
  Against: { side: Schema.Literals(["now", "before"]) },
  File: { path: Schema.String },
  Unfold: { id: Schema.String },
  Naming: { open: Schema.Boolean },
  Name: { name: Schema.String },
  Named: { version: opaque<Checkpoint>("Checkpoint") },
  Confirm: { open: Schema.Boolean },
  Restore: {},
  Restored: { name: Schema.String },
  Close: {},
})
const Load = Command.make("LoadVersions", { args: { project: Schema.String }, mode: "switch" }, ({ project }) =>
  request("checkpoints_list", { params: { project } }, { ok: (list) => Message.Loaded({ list }), fail: (problem) => Message.Failed({ problem }) }),
)
const Read = Command.make("ReadVersion", { args: { project: Schema.String, checkpoint: Schema.String } }, ({ project, checkpoint }) =>
  request("checkpoint_get", { params: { project, checkpoint } }, { ok: (detail) => Message.Read({ detail }), fail: (problem) => Message.Failed({ problem }) }),
)
const Name = Command.make("NameVersion", { args: { project: Schema.String, name: Schema.String } }, ({ project, name }) =>
  request("checkpoint_create", { params: { project }, body: { name } }, { ok: (version) => Message.Named({ version }), fail: (problem) => Message.Failed({ problem }) }),
)
const Restore = Command.make("RestoreVersion", { args: { project: Schema.String, checkpoint: Schema.String, name: Schema.String } }, ({ project, checkpoint, name }) =>
  request("checkpoint_restore", { params: { project, checkpoint } }, { ok: () => Message.Restored({ name }), fail: (problem) => Message.Failed({ problem }) }),
)
export const versionName = (c: Checkpoint) => c.name || `${checkpointKind[c.kind]}, ${clock(c.created_at * 1000)}`

export type VersionRow = { readonly type: "one"; readonly version: Checkpoint } | { readonly type: "fold"; readonly id: string; readonly versions: readonly Checkpoint[] }
/** Versions by day, newest first. More than three automatic ones in a row fold into one line. */
export function versionDays(list: readonly Checkpoint[], now = Date.now()): { day: string; rows: VersionRow[] }[] {
  const days: { day: string; versions: Checkpoint[] }[] = []
  for (const version of [...list].sort((a, b) => b.created_at - a.created_at)) {
    const day = dayHeading(version.created_at * 1000, now)
    if (days.at(-1)?.day === day) days.at(-1)!.versions.push(version)
    else days.push({ day, versions: [version] })
  }
  return days.map(({ day, versions }) => {
    const rows: VersionRow[] = []
    let run: Checkpoint[] = []
    const flush = () => {
      if (run.length > 3) rows.push({ type: "fold", id: run[0]!.id, versions: run })
      else rows.push(...run.map((version) => ({ type: "one" as const, version })))
      run = []
    }
    for (const version of versions) {
      if (version.kind === "auto" && !version.name) run.push(version)
      else {
        flush()
        rows.push({ type: "one", version })
      }
    }
    flush()
    return { day, rows }
  })
}
export interface FileChange {
  readonly path: string
  readonly before: string | null
  readonly after: string | null
  readonly text: boolean
}
export function changesSince(detail: CheckpointDetail): FileChange[] {
  return detail.diffs
    .filter((d) => d.status !== "unchanged")
    .map((d) => ({ path: d.path, before: d.checkpoint_text ?? null, after: d.current_text ?? null, text: d.checkpoint_text != null || d.current_text != null }))
}
export function changesBetween(before: CheckpointDetail, after: CheckpointDetail): FileChange[] {
  const old = new Map(before.files.map((f) => [f.path, f]))
  const now = new Map(after.files.map((f) => [f.path, f]))
  return [...new Set([...old.keys(), ...now.keys()])]
    .sort((a, b) => a.localeCompare(b))
    .flatMap((path) => {
      const a = old.get(path),
        b = now.get(path)
      if (a && b && a.text === b.text && a.hash === b.hash) return []
      return [{ path, before: a?.text ?? null, after: b?.text ?? null, text: a?.text != null || b?.text != null }]
    })
}
export const HistoryDrawer = Html.component({
  name: "HistoryDrawer",
  props: Schema.Struct({ project: Schema.String, editable: Schema.Boolean }),
  model: Schema.Struct({
    list: Schema.NullOr(List),
    problem: Schema.NullOr(Problem),
    selected: Schema.NullOr(Schema.String),
    details: opaque<ReadonlyMap<string, CheckpointDetail>>("Details"),
    against: Schema.Literals(["now", "before"]),
    file: Schema.NullOr(Schema.String),
    unfolded: Schema.Array(Schema.String),
    naming: Schema.Boolean,
    confirming: Schema.Boolean,
  }),
  message: Message,
  events: UiSchema.TaggedEnum({ Closed: {} }),
}).make({
  init: ($) =>
    $.set({ list: null, problem: null, selected: null, details: new Map(), against: "now", file: null, unfolded: [], naming: false, confirming: false }).run(
      Load.make({ project: $.props.project }),
    ),
  update: {
    Loaded: ($, { list }) => {
      const sorted = [...list].sort((a, b) => b.created_at - a.created_at)
      const next = $.evolve({ list: sorted, problem: null, details: new Map() })
      const id = sorted.some((c) => c.id === $.model.selected) ? $.model.selected : sorted[0]?.id
      return id ? $.evolve({ list: sorted, problem: null, details: new Map(), selected: id }).run(Read.make({ project: $.props.project, checkpoint: id })) : next
    },
    Failed: ($, { problem }) => $.evolve({ problem, confirming: false }),
    Select: ($, { id }) => {
      const { details, list, against } = $.model
      const next = $.evolve({ selected: id, file: null, problem: null })
      const before = against === "before" ? previous(list ?? [], id)?.id : undefined
      const wanted = [id, before].filter((x): x is string => x !== undefined && !details.has(x))
      return next.run(...wanted.map((checkpoint) => Read.make({ project: $.props.project, checkpoint })))
    },
    Read: ($, { detail }) => $.evolve({ details: new Map([...$.model.details, [detail.checkpoint.id, detail]]) }),
    Against: ($, { side }) => {
      const before = side === "before" && $.model.selected ? previous($.model.list ?? [], $.model.selected)?.id : undefined
      const next = $.evolve({ against: side, file: null })
      return before && !$.model.details.has(before) ? next.run(Read.make({ project: $.props.project, checkpoint: before })) : next
    },
    File: ($, { path }) => $.evolve({ file: path }),
    Unfold: ($, { id }) => $.evolve({ unfolded: [...$.model.unfolded, id] }),
    Naming: ($, { open }) => $.evolve({ naming: open, problem: null }).run(...(open ? [] : [focusOn("#name-version")])),
    Name: ($, { name }) => $.evolve({ problem: null }).run(Name.make({ project: $.props.project, name })),
    Named: ($, { version }) =>
      $.evolve({ naming: false, selected: version.id }).run(announce(`Saved as "${versionName(version)}".`), Load.make({ project: $.props.project }), focusOn("#name-version")),
    Confirm: ($, { open }) => $.evolve({ confirming: open }).run(...(open ? [] : [focusOn("#restore-version")])),
    Restore: ($) => {
      const version = $.model.list?.find((c) => c.id === $.model.selected)
      return version ? $.evolve({}).run(Restore.make({ project: $.props.project, checkpoint: version.id, name: versionName(version) })) : $.model
    },
    Restored: ($, { name }) =>
      $.evolve({ confirming: false }).run(toast(`Restored "${name}"`, "The text from before is saved as a version."), Load.make({ project: $.props.project }), focusOn("#restore-version")),
    Close: ($) => $.evolve({}).emit({ _tag: "Closed" }),
  },
  view: (h, m) => {
    const { editable } = h.props
    const list = m.list ?? []
    const version = list.find((c) => c.id === m.selected)
    const detail = m.selected ? m.details.get(m.selected) : undefined
    const before = m.selected ? previous(list, m.selected) : undefined
    const old = before && m.details.get(before.id)
    const changes = !detail ? undefined : m.against === "now" ? changesSince(detail) : !before ? [] : old ? changesBetween(old, detail) : undefined
    const at = Math.max(0, changes?.findIndex((c) => c.path === m.file) ?? 0)
    const file = changes?.[at]
    const row = (c: Checkpoint) =>
      h.li.key(c.id).children(
        h.button
          .class("block w-full rounded-control px-3 py-1.5 text-left", c.id === m.selected ? "bg-accent-soft" : "hover:bg-sunken", c.name ? "font-bold" : "text-ink-2")
          .attrs({ type: "button", "aria-current": c.id === m.selected ? "true" : undefined, title: fullDate(c.created_at * 1000) })
          .on("click", Message.Select({ id: c.id }))
          .children(h.span.class("block break-words").children(versionName(c)), c.name && h.span.class("block text-note font-normal text-ink-2").children(clock(c.created_at * 1000))),
      )
    return dialog(h, {
      key: "history",
      title: "History",
      drawer: true,
      onClose: Message.Close(),
      body: [
        h.div.class("flex shrink-0 items-center gap-3 border-b border-line px-5 py-2").children(
          h.p.class("flex-1 text-ink-2").children("Nisaba saves versions by itself. Name one to find it again."),
          editable && button(h, { label: "Name this version", id: "name-version", onPress: Message.Naming({ open: true }) }),
        ),
        m.problem && !m.naming && h.div.class("px-5 py-2").children(errorLine(h, m.problem.message)),
        !m.list && !m.problem && h.div.class("p-5").children(waiting(h, "Loading the versions…")),
        m.list && !list.length && h.p.class("p-5 text-ink-2").children("No versions yet. One is saved after your first changes."),
        list.length > 0 &&
          h.div.class("flex min-h-0 flex-1 max-tablet:flex-col").children(
            h.nav.class("w-55 shrink-0 overflow-y-auto border-r border-line p-2 max-tablet:max-h-48 max-tablet:w-full").attr("aria-label", "Versions").children(
              versionDays(list).map(({ day, rows }) =>
                h.section.key(day).children(
                  h.h3.class("px-3 pt-2 pb-1 text-note font-bold").children(day),
                  h.ul(
                    rows.flatMap((r) =>
                      r.type === "one"
                        ? [row(r.version)]
                        : m.unfolded.includes(r.id) || r.versions.some((v) => v.id === m.selected)
                          ? r.versions.map(row)
                          : [
                              h.li.key("fold-" + r.id).children(
                                h.button
                                  .class("block w-full rounded-control px-3 py-1.5 text-left text-ink-2 underline underline-offset-2 hover:bg-sunken")
                                  .attrs({ type: "button", "aria-expanded": "false" })
                                  .on("click", Message.Unfold({ id: r.id }))
                                  .children(`${r.versions.length} automatic versions`),
                              ),
                            ],
                    ),
                  ),
                ),
              ),
            ),
            version &&
              h.section.class("flex min-w-0 flex-1 flex-col").attr("aria-label", versionName(version)).children(
                h.div.class("flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-line px-4 py-3").children(
                  h.div.class("min-w-40 flex-1").children(
                    h.h3.class("font-paper text-title font-semibold break-words").children(versionName(version)),
                    h.p.class("text-note text-ink-2").children(
                      [fullDate(version.created_at * 1000), version.author_name, changes && `${plural(changes.length, "file")} changed ${m.against === "now" ? "since" : "in it"}`].filter(Boolean).join(", "),
                    ),
                  ),
                  segmented(h, {
                    key: "against",
                    label: "Show the changes",
                    value: m.against,
                    items: [
                      { value: "now", label: "Compare with current" },
                      { value: "before", label: "Compare with previous" },
                    ],
                    onPick: (side) => Message.Against({ side }),
                  }),
                  editable && button(h, { label: "Restore this version", id: "restore-version", variant: "primary", onPress: Message.Confirm({ open: true }) }),
                ),
                changes && changes.length > 0 &&
                  h.div.class("flex shrink-0 items-center gap-2 border-b border-line px-4 py-1").children(
                    h.p.class("min-w-0 flex-1 truncate font-source text-note").children(file!.path),
                    h.span.class("text-note text-ink-2 tabular-nums").children(`${at + 1} of ${plural(changes.length, "file")}`),
                    iconButton(h, { icon: "back", label: "Previous file", onPress: Message.File({ path: changes[Math.max(0, at - 1)]!.path }), ...(at === 0 ? { blocked: "This is the first file" } : {}) }),
                    iconButton(h, {
                      icon: "next",
                      label: "Next file",
                      onPress: Message.File({ path: changes[Math.min(changes.length - 1, at + 1)]!.path }),
                      ...(at >= changes.length - 1 ? { blocked: "This is the last file" } : {}),
                    }),
                  ),
                h.div.class("min-h-0 flex-1 overflow-y-auto").children(
                  !changes
                    ? h.div.class("p-4").children(waiting(h, "Comparing…"))
                    : !file
                      ? h.p.class("p-4 text-ink-2").children(m.against === "before" && !before ? "This is the first version." : "Nothing changed.")
                      : file.text
                        ? diffView(h, { path: file.path, before: file.before ?? "", after: file.after ?? "" })
                        : h.p.class("p-4 text-ink-2").children("This file is not text. It was added, removed or replaced."),
                ),
              ),
          ),
        m.naming &&
          TextDialog(h, {
            key: "name",
            props: { title: "Name this version", label: "Name", value: "", action: "Save version", hint: "Such as Submitted to journal.", busy: h.isRunning(Name), error: m.problem?.message ?? null, maxLength: 200 },
            onEmit: { Submitted: ({ value }) => Message.Name({ name: value }), Closed: () => Message.Naming({ open: false }) },
          }),
        m.confirming &&
          version &&
          confirm(h, {
            key: "restore",
            title: "Restore this version?",
            text: `The project returns to "${versionName(version)}". Nisaba saves the current text as a version first. Comments stay.`,
            action: "Restore this version",
            safe: true,
            busy: h.isRunning(Restore),
            onConfirm: Message.Restore(),
            onClose: Message.Confirm({ open: false }),
          }),
      ],
    })
  },
})
/** The version saved before this one. The list is newest first. */
const previous = (list: readonly Checkpoint[], id: string) => list[list.findIndex((c) => c.id === id) + 1]
