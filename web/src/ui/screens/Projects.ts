/** The list of papers. What needs a decision comes before when it was touched. */
import { Schema } from "effect"
import { Command, Head, UiSchema } from "effect/ui"
import { Html, HtmlSubscription } from "effect/ui/html"
import { LIMITS, type Project, type User } from "../../api/api.gen"
import { download } from "../../workspace/export"
import { Go, Routes } from "../Router"
import { button, confirm, errorLine, MenuButton, segmented, textField, waiting, type MenuRow } from "../shared/controls"
import { focusOn, rememberFocus, returnFocus } from "../shared/dom"
import { IncomingFiles, windowDrop } from "../shared/files"
import { fullDate, needsReview, plural, roleName, shortDate } from "../shared/format"
import { heading, logoImage, page } from "../shared/frame"
import { announce, failure, toast } from "../shared/notifications"
import { opaque } from "../shared/opaque"
import { Problem, request } from "../shared/request"
import { TextDialog } from "../shared/TextDialog"
import { DiskReconcileModal } from "../workspace/DiskReconcileModal"
import { ShareModal } from "../workspace/ShareModal"
import { ArchiveDialog, NewProject } from "./NewProject"

const List = opaque<readonly Project[]>("Projects")
const One = opaque<Project>("Project")
const Open = UiSchema.TaggedEnum({
  New: { files: IncomingFiles },
  Archive: { files: IncomingFiles },
  Share: { project: One },
  Rename: { project: One },
  Delete: { project: One },
  Disk: { project: One },
})
const Message = UiSchema.TaggedEnum({
  Loaded: { list: List },
  FailedLoad: { problem: Problem },
  Retry: {},
  Filtered: { value: Schema.String },
  Owner: { value: Schema.Literals(["all", "owned", "shared"]) },
  FocusFilter: {},
  Hovered: { over: Schema.Boolean },
  Dropped: { files: IncomingFiles },
  Show: { what: Open },
  Hide: {},
  Picked: { project: One, value: Schema.String },
  Created: { id: Schema.String },
  SubmittedRename: { name: Schema.String },
  Delete: {},
  Changed: { words: Schema.String },
  Failed: { problem: Problem },
  Exported: { error: Schema.NullOr(Schema.String), name: Schema.String },
})
const Load = Command.make("LoadProjects", { mode: "switch" }, () =>
  request("projects_list", {}, { ok: (list) => Message.Loaded({ list }), fail: (problem) => Message.FailedLoad({ problem }) }),
)
const Rename = Command.make("RenameProject", { args: { id: Schema.String, name: Schema.String } }, ({ id, name }) =>
  request(
    "project_update",
    { params: { project: id }, body: { name } },
    { ok: (p) => Message.Changed({ words: `Renamed to "${p.name}"` }), fail: (problem) => Message.Failed({ problem }) },
  ),
)
const Remove = Command.make("DeleteProject", { args: { id: Schema.String, name: Schema.String } }, ({ id, name }) =>
  request(
    "project_delete",
    { params: { project: id } },
    { ok: () => Message.Changed({ words: `Deleted "${name}"` }), fail: (problem) => Message.Failed({ problem }) },
  ),
)
const Archive = Command.make("ExportArchive", { args: { id: Schema.String, name: Schema.String } }, ({ id, name }) =>
  request(
    "project_archive",
    { params: { project: id }, query: { history: true } },
    {
      ok: (blob) => {
        download(blob, name + ".zip")
        return Message.Exported({ error: null, name: name + ".zip" })
      },
      fail: (p) => Message.Exported({ error: p.message, name }),
    },
  ),
)

export type Ownership = "all" | "owned" | "shared"
export function filterProjects(list: readonly Project[], filter: string, owner: Ownership) {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean)
  return list.filter(
    (p) => (owner === "all" || (p.role === "owner") === (owner === "owned")) && words.every((w) => p.name.toLowerCase().includes(w)),
  )
}
const rowItems = (p: Project): MenuRow[] => [
  { value: "open", label: "Open" },
  { value: "share", label: p.role === "owner" ? "Share" : "People" },
  ...(p.role === "owner" ? [{ value: "rename", label: "Rename" }] : []),
  { value: "export", label: "Export archive" },
  ...(p.disk_status?.linked ? [{ value: "disk", label: "Reconcile from disk" }] : []),
  ...(p.role === "owner" ? [{ value: "delete", label: "Delete", danger: true, line: true }] : []),
]

export const Projects = Html.component({
  name: "Projects",
  props: Schema.Struct({ user: opaque<User>("User") }),
  model: Schema.Struct({
    list: Schema.NullOr(List),
    problem: Schema.NullOr(Problem),
    filter: Schema.String,
    owner: Schema.Literals(["all", "owned", "shared"]),
    over: Schema.Boolean,
    open: Schema.NullOr(Open),
    failed: Schema.NullOr(Problem),
  }),
  message: Message,
}).make({
  init: ($) => $.set({ list: null, problem: null, filter: "", owner: "all", over: false, open: null, failed: null }).run(Load.make()),
  head: () => [Head.title("Projects, Nisaba")],
  subscriptions: () => [
    windowDrop({ hover: (over) => Message.Hovered({ over }), drop: (files) => Message.Dropped({ files }) }),
    HtmlSubscription.onDocument(
      "keydown",
      (k) => (k.key === "/" && !k.editable && !k.modal && !k.ctrl && !k.meta && !k.alt ? Message.FocusFilter() : undefined),
      { preventDefault: true },
    ),
  ],
  update: {
    Loaded: ($, { list }) => $.evolve({ list, problem: null }),
    FailedLoad: ($, { problem }) => $.evolve({ problem }),
    Retry: ($) => $.evolve({ problem: null }).run(Load.make()),
    Filtered: ($, { value }) => {
      const count = filterProjects($.model.list ?? [], value, $.model.owner).length
      return $.evolve({ filter: value }).run(announce(`${plural(count, "project")}.`))
    },
    Owner: ($, { value }) => $.evolve({ owner: value }),
    FocusFilter: ($) => $.evolve({}).run(focusOn("[data-field=filter]")),
    Hovered: ($, { over }) => $.evolve({ over }),
    Dropped: ($, { files }) => {
      if ($.model.open && $.model.open._tag !== "New" && $.model.open._tag !== "Archive") return $.model
      const archive = files.length === 1 && /\.zip$/i.test(files[0]!.path)
      return $.evolve({ open: archive ? Open.Archive({ files }) : Open.New({ files }), over: false })
    },
    Show: ($, { what }) => $.evolve({ open: what, failed: null }).run(rememberFocus()),
    Hide: ($) => $.evolve({ open: null, failed: null }).run(returnFocus()),
    Picked: ($, { project, value }) => {
      const show = (open: typeof Open.Type) => $.evolve({ open, failed: null })
      if (value === "open") return $.evolve({}).run(Go.Workspace.push({ params: { id: project.id } }).pipe(Command.asNoop))
      if (value === "share") return show(Open.Share({ project })).run(rememberFocus())
      if (value === "rename") return show(Open.Rename({ project })).run(rememberFocus())
      if (value === "delete") return show(Open.Delete({ project })).run(rememberFocus())
      if (value === "disk") return show(Open.Disk({ project })).run(rememberFocus())
      return $.evolve({}).run(announce("Exporting."), Archive.make({ id: project.id, name: project.name }))
    },
    Created: ($, { id }) => $.evolve({ open: null }).run(Go.Workspace.push({ params: { id } }).pipe(Command.asNoop)),
    SubmittedRename: ($, { name }) =>
      $.model.open?._tag === "Rename" ? $.evolve({ failed: null }).run(Rename.make({ id: $.model.open.project.id, name })) : $.model,
    Delete: ($) => (Open.guards.Delete($.model.open) ? $.evolve({ failed: null }).run(Remove.make($.model.open.project)) : $.model),
    Changed: ($, { words }) => $.evolve({ open: null, failed: null }).run(toast(words), Load.make(), returnFocus()),
    Failed: ($, { problem }) => $.evolve({ failed: problem }),
    Exported: ($, { error, name }) =>
      error
        ? $.evolve({}).run(announce("Export failed."), failure("The archive could not be exported", error))
        : $.evolve({}).run(announce(`Exported ${name}.`), toast(`Exported ${name}`)),
  },
  view: (h, m) => {
    const { user } = h.props
    const list = m.list ?? []
    const shown = filterProjects(list, m.filter, m.owner)
    const start = (variant: "primary" | "secondary") => [
      button(h, { label: "Import archive", id: "import-archive", onPress: Message.Show({ what: Open.Archive({ files: [] }) }) }),
      button(h, { label: "New project", id: "new-project-button", variant, onPress: Message.Show({ what: Open.New({ files: [] }) }) }),
    ]
    return h.div(
      page(h, {
        user,
        current: "projects",
        children: [
          h.div.class("mb-5 flex flex-wrap items-center gap-3").children(h.div.class("flex-1").children(heading(h, "Projects")), list.length > 0 && start("primary")),
          m.problem &&
            h.div
              .class("flex items-center gap-3")
              .children(errorLine(h, m.problem.message), button(h, { label: "Try again", onPress: Message.Retry() })),
          m.list === null && !m.problem && waiting(h, "Loading your projects…"),
          m.list?.length === 0 &&
            h.div.class("flex max-w-md flex-col gap-3 pt-6").children(
              logoImage(h, "large"),
              h.h2.class("font-paper text-title font-semibold").children("No projects yet"),
              h.p("Drop a folder with your Typst files here, or start with an empty paper."),
              h.div.class("flex flex-row-reverse justify-end gap-2").children(...start("primary")),
            ),
          list.length > 0 &&
            h.div(
              h.div.class("mb-2 flex flex-wrap items-center gap-3").children(
                h.div.class("w-80 max-w-full").children(
                  textField(h, {
                    key: "filter",
                    label: "Filter by name",
                    hideLabel: true,
                    placeholder: "Filter by name, press / to start",
                    type: "search",
                    value: m.filter,
                    onUpdate: (value) => Message.Filtered({ value }),
                  }),
                ),
                segmented(h, {
                  key: "owner",
                  label: "Whose projects",
                  value: m.owner,
                  items: [
                    { value: "all", label: "All" },
                    { value: "owned", label: "Owned by me" },
                    { value: "shared", label: "Shared with me" },
                  ],
                  onPick: (value) => Message.Owner({ value }),
                }),
              ),
              h.table.class("w-full border-collapse text-left").children(
                h.caption.class("sr-only").children("Projects, most recently changed first"),
                h.thead.class("max-tablet:sr-only").children(
                  h.tr.class("text-note text-ink-2").children(
                    ["Name", "Needs review", "Updated", "Disk"].map((t) => h.th.class("border-b border-line py-1.5 pr-4 font-normal").attr("scope", "col").children(t)),
                    h.th.class("w-9 border-b border-line").children(h.span.class("sr-only").children("Actions")),
                  ),
                ),
                h.tbody(
                  shown.map((p) =>
                    h.tr
                      .key(p.id)
                      .class("project-row relative border-b border-line hover:bg-surface")
                      .children(
                        h.th.class("py-3 pr-4 font-normal").attr("scope", "row").children(
                          h.a
                            .class("block font-paper text-[1.0625rem]/6 font-semibold break-words after:absolute after:inset-0 hover:underline")
                            .attr("href", Routes.Workspace.href({ params: { id: p.id } }))
                            .children(p.name),
                          h.span.class("text-note text-ink-2").children(roleName[p.role]),
                        ),
                        h.td.class("py-3 pr-4", !(p.open_comments || p.pending_suggestions) && "text-ink-2").children(needsReview(p.open_comments, p.pending_suggestions)),
                        h.td.class("py-3 pr-4 whitespace-nowrap").children(
                          h.time.attrs({ datetime: new Date(p.updated_at * 1000).toISOString(), title: fullDate(p.updated_at * 1000) }).children(shortDate(p.updated_at * 1000)),
                        ),
                        h.td.class("relative z-1 py-3 pr-4 whitespace-nowrap").children(
                          p.disk_status?.linked &&
                            (p.disk_status.in_sync
                              ? h.span.class("text-ink-2").children("In sync")
                              : button(h, {
                                  label: `${p.disk_status.change_count} changed`,
                                  name: `${p.disk_status.change_count} changed on disk, reconcile ${p.name}`,
                                  small: true,
                                  onPress: Message.Show({ what: Open.Disk({ project: p }) }),
                                })),
                        ),
                        h.td.class("relative z-1 py-3 text-right").children(
                          MenuButton(h, {
                            key: "menu",
                            props: { label: `Actions for ${p.name}`, icon: "more", iconOnly: true, align: "end", items: rowItems(p) },
                            onEmit: { Picked: ({ value }) => Message.Picked({ project: p, value }) },
                          }),
                        ),
                      ),
                  ),
                ),
              ),
              shown.length === 0 && h.p.class("py-6 text-ink-2").children("No project matches."),
              h.p.class("pt-5 text-ink-2").children("Drop a folder, .typ files or a Nisaba archive anywhere to start a project."),
            ),
        ],
      }),
      m.over &&
        h.div
          .class("pointer-events-none fixed inset-3 z-40 grid place-items-center rounded-dialog border-2 border-accent bg-accent-soft/80")
          .children(h.p.class("font-paper text-heading font-semibold").children("Drop to start a project")),
      m.open &&
        Open.match(m.open, {
          New: ({ files }) =>
            NewProject(h, {
              key: `new-${files.length}-${files[0]?.path ?? ""}`,
              props: { files },
              onEmit: { Closed: () => Message.Hide(), Created: ({ id }) => Message.Created({ id }) },
            }),
          Archive: ({ files }) =>
            ArchiveDialog(h, {
              key: "archive-" + (files[0]?.path ?? ""),
              props: { files },
              onEmit: { Closed: () => Message.Hide(), Created: ({ id }) => Message.Created({ id }) },
            }),
          Share: ({ project }) =>
            ShareModal(h, {
              key: "share-" + project.id,
              props: { project, me: user.id },
              onEmit: { Closed: () => Message.Hide(), Left: () => Message.Changed({ words: `You left "${project.name}"` }) },
            }),
          Disk: ({ project }) =>
            DiskReconcileModal(h, {
              key: "disk-" + project.id,
              props: { project },
              onEmit: { Closed: () => Message.Hide(), Applied: () => Message.Changed({ words: "Reconciled" }) },
            }),
          Rename: ({ project }) =>
            TextDialog(h, {
              key: "rename-" + project.id,
              props: {
                title: "Rename project",
                label: "Name",
                value: project.name,
                action: "Rename",
                error: m.failed?.message ?? null,
                busy: h.isRunning(Rename),
                maxLength: LIMITS.projectNameMaxChars,
              },
              onEmit: { Closed: () => Message.Hide(), Submitted: ({ value }) => Message.SubmittedRename({ name: value }) },
            }),
          Delete: ({ project }) =>
            confirm(h, {
              key: "delete-" + project.id,
              title: `Delete "${project.name}"?`,
              text: "This removes its files, all comments and all versions, for everyone in it. It cannot be undone.",
              action: "Delete project",
              onConfirm: Message.Delete(),
              onClose: Message.Hide(),
              busy: h.isRunning(Remove),
              error: m.failed?.message,
            }),
        }),
    )
  },
})
