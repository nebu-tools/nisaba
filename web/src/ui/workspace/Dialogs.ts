/** The dialogs of the workspace, one at a time. It answers the commands that open them and does what they ask for. */
import { Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import type { Project } from "../../api/api.gen"
import type { Identity } from "../../sync/session"
import type { ExportOptions } from "../../workspace/export"
import type { Location } from "../../workspace/locations"
import type { PrefsEdit } from "../../workspace/prefs"
import type { StudioSession } from "../../workspace/session"
import { act } from "../shared/act"
import { restyle } from "../shared/appearance"
import { confirm, dialog } from "../shared/controls"
import { rememberFocus, returnFocus } from "../shared/dom"
import { announce, failure, toast } from "../shared/notifications"
import { opaque } from "../shared/opaque"
import { readingPrefs, themePrefs } from "../shared/PrefsForm"
import { Problem, request } from "../shared/request"
import { TextDialog } from "../shared/TextDialog"
import { CommandPalette } from "./CommandPalette"
import { issue, onCommand, type CommandId } from "./commands"
import { DiskReconcileModal } from "./DiskReconcileModal"
import { ExportModal } from "./ExportModal"
import { GitSyncModal } from "./GitSyncModal"
import { HistoryDrawer } from "./HistoryDrawer"
import type { Notes, Snapshot } from "./notes"
import { NamesSchema } from "./ReviewRail"
import { ShareModal } from "./ShareModal"
import { shortcutSheet } from "./ShortcutSheet"
import { TypesetPicker } from "./TypesetPicker"
import { Cursor, WhereAmI } from "./WhereAmI"

const What = Schema.Literals(["palette", "goto-file", "typeset", "export", "share", "history", "github", "disk", "appearance", "shortcuts", "where", "rename", "delete", "leave"])
type What = typeof What.Type
const ProjectSchema = opaque<Project>("Project")
const Message = UiSchema.TaggedEnum({
  Show: { what: What },
  Hide: {},
  Command: { id: opaque<CommandId>("CommandId") },
  OpenFile: { id: Schema.String },
  Place: { range: opaque<Location>("Location") },
  Note: { id: Schema.String },
  Entry: { path: Schema.String },
  Default: {},
  Problems: {},
  Look: { edit: opaque<PrefsEdit>("PrefsEdit") },
  Failed: { message: Schema.String },
  Export: { options: opaque<ExportOptions>("ExportOptions") },
  Exported: { name: Schema.String },
  NotExported: { message: Schema.String },
  Rename: { name: Schema.String },
  Renamed: { project: ProjectSchema },
  Delete: {},
  Leave: {},
  Gone: { words: Schema.String },
  Refused: { problem: Problem },
})
const Rename = Command.make("RenameProject", { args: { project: Schema.String, name: Schema.String } }, ({ project, name }) =>
  request("project_update", { params: { project }, body: { name } }, { ok: (project) => Message.Renamed({ project }), fail: (problem) => Message.Refused({ problem }) }),
)
const Delete = Command.make("DeleteProject", { args: { project: Schema.String, name: Schema.String } }, ({ project, name }) =>
  request("project_delete", { params: { project } }, { ok: () => Message.Gone({ words: `Deleted "${name}"` }), fail: (problem) => Message.Refused({ problem }) }),
)
const Leave = Command.make("LeaveProject", { args: { project: Schema.String, user: Schema.String, name: Schema.String } }, ({ project, user, name }) =>
  request("member_remove", { params: { project, user } }, { ok: () => Message.Gone({ words: `You left "${name}"` }), fail: (problem) => Message.Refused({ problem }) }),
)
const show = (what: What) => Message.Show({ what })

export const Dialogs = Html.component({
  name: "Dialogs",
  props: Schema.Struct({
    studio: opaque<StudioSession>("Studio"),
    snap: opaque<Snapshot>("Snapshot"),
    notes: opaque<Notes>("Notes"),
    project: ProjectSchema,
    me: opaque<Identity>("Identity"),
    guest: Schema.Boolean,
    names: NamesSchema,
    label: Schema.String,
    recent: Schema.Array(Schema.String),
    cursor: Schema.NullOr(Cursor),
    sourceOpen: Schema.Boolean,
  }),
  model: Schema.Struct({ open: Schema.NullOr(What), exporting: Schema.Boolean, exportError: Schema.NullOr(Schema.String), problem: Schema.NullOr(Problem) }),
  message: Message,
  events: UiSchema.TaggedEnum({
    OpenFile: { id: Schema.String },
    Place: { range: opaque<Location>("Location") },
    Note: { id: Schema.String },
    Entry: { path: Schema.String, asDefault: Schema.Boolean },
    Problems: {},
    Renamed: { project: ProjectSchema },
    Gone: {},
  }),
}).make({
  init: () => ({ open: null, exporting: false, exportError: null, problem: null }),
  subscriptions: () => [
    onCommand({
      palette: show("palette"),
      "goto-file": show("goto-file"),
      typeset: show("typeset"),
      export: show("export"),
      share: show("share"),
      history: show("history"),
      github: show("github"),
      disk: show("disk"),
      appearance: show("appearance"),
      shortcuts: show("shortcuts"),
      where: show("where"),
      "rename-project": show("rename"),
      "delete-project": show("delete"),
      leave: show("leave"),
      "make-default": Message.Default(),
    }),
  ],
  update: {
    Show: ($, { what }) =>
      (what === "share" || what === "github") && $.props.guest
        ? $.model
        : $.evolve({ open: what, problem: null, ...($.model.exporting ? {} : { exportError: null }) }).run(rememberFocus()),
    Hide: ($) => $.evolve({ open: null }).run(returnFocus()),
    // The palette gives the focus back first, so a dialog it opens returns to the same place.
    Command: ($, { id }) => $.evolve({ open: null }).run(returnFocus(), issue(id)),
    OpenFile: ($, { id }) => $.evolve({ open: null }).emit({ _tag: "OpenFile", id }),
    Place: ($, { range }) => $.evolve({ open: null }).emit({ _tag: "Place", range }),
    Note: ($, { id }) => $.evolve({ open: null }).emit({ _tag: "Note", id }),
    Entry: ($, { path }) => $.evolve({ open: null }).emit({ _tag: "Entry", path, asDefault: false }).run(returnFocus("#typeset")),
    Default: ($) =>
      $.props.snap.role === "owner"
        ? $.evolve({ open: $.model.open === "typeset" ? null : $.model.open }).emit({ _tag: "Entry", path: $.props.snap.entry, asDefault: true }).run(...($.model.open === "typeset" ? [returnFocus("#typeset")] : []))
        : $.model,
    Problems: ($) => $.evolve({ open: null }).emit({ _tag: "Problems" }),
    Look: ($, { edit }) =>
      $.evolve({}).run(act("Look", () => restyle($.props.studio, edit), () => Component.noop, (message) => Message.Failed({ message }))),
    Failed: ($, { message }) => $.evolve({}).run(failure(message)),
    Export: ($, { options }) => {
      const { studio } = $.props
      return $.evolve({ exporting: true, exportError: null }).run(
        announce("Exporting."),
        act(
          "Export",
          () => {
            studio.configure(() => ({ lastExportFormat: options.format }))
            return studio.export(options)
          },
          (name) => Message.Exported({ name }),
          (message) => Message.NotExported({ message }),
        ),
      )
    },
    Exported: ($, { name }) =>
      $.evolve({ exporting: false, open: $.model.open === "export" ? null : $.model.open }).run(toast(`Exported ${name}`), announce(`Exported ${name}.`), ...($.model.open === "export" ? [returnFocus("#export")] : [])),
    NotExported: ($, { message }) => {
      const next = $.evolve({ exporting: false, exportError: message }).run(announce("Export failed."))
      return $.model.open === "export" ? next : next.run(failure("The paper could not be exported", message))
    },
    Rename: ($, { name }) => $.evolve({ problem: null }).run(Rename.make({ project: $.props.project.id, name })),
    Renamed: ($, { project }) => $.evolve({ open: null }).emit({ _tag: "Renamed", project }).run(announce(`Renamed to ${project.name}.`), returnFocus()),
    Delete: ($) => $.evolve({ problem: null }).run(Delete.make({ project: $.props.project.id, name: $.props.project.name })),
    Leave: ($) => $.evolve({ problem: null }).run(Leave.make({ project: $.props.project.id, user: $.props.me.id, name: $.props.project.name })),
    Gone: ($, { words }) => $.evolve({ open: null }).emit({ _tag: "Gone" }).run(toast(words)),
    Refused: ($, { problem }) => $.evolve({ problem }),
  },
  view: (h, m) => {
    const { studio, snap, notes, project, me, guest, names, label, recent, cursor, sourceOpen } = h.props
    const hide = { Closed: () => Message.Hide() }
    const palette = (filesOnly: boolean) =>
      CommandPalette(h, {
        key: filesOnly ? "goto-file" : "palette",
        props: { studio, snap, notes, names, guest, filesOnly, sourceOpen },
        onEmit: {
          ...hide,
          Command: ({ id }) => Message.Command({ id }),
          OpenFile: ({ id }) => Message.OpenFile({ id }),
          Heading: ({ range }) => Message.Place({ range }),
          Note: ({ id }) => Message.Note({ id }),
        },
      })
    const drawn = () => {
      switch (m.open) {
        case "palette":
          return palette(false)
        case "goto-file":
          return palette(true)
        case "typeset":
          return TypesetPicker(h, {
            key: "typeset",
            props: { snap, entrypoint: project.entrypoint, recent, mayDefault: snap.role === "owner" },
            onEmit: { ...hide, Picked: ({ path }) => Message.Entry({ path }), Default: () => Message.Default() },
          })
        case "export":
          return ExportModal(h, {
            key: "export",
            props: { snap, notes, project: project.name, label, busy: m.exporting, error: m.exportError },
            onEmit: { ...hide, Run: ({ options }) => Message.Export({ options }), Errors: () => Message.Problems() },
          })
        case "share":
          return ShareModal(h, { key: "share", props: { project: { ...project, role: snap.role }, me: me.id }, onEmit: { ...hide, Left: () => Message.Gone({ words: `You left "${project.name}"` }) } })
        case "history":
          return HistoryDrawer(h, { key: "history", props: { project: project.id, editable: studio.editable }, onEmit: hide })
        case "github":
          return GitSyncModal(h, { key: "github", props: { project: { ...project, role: snap.role } }, onEmit: hide })
        case "disk":
          return DiskReconcileModal(h, { key: "disk", props: { project: { ...project, role: snap.role } }, onEmit: { ...hide, Applied: () => Message.Hide() } })
        case "appearance": {
          const change = (edit: PrefsEdit) => Message.Look({ edit })
          return dialog(h, {
            key: "appearance",
            title: "Appearance",
            width: "narrow",
            onClose: Message.Hide(),
            body: [
              h.div
                .class("flex flex-col gap-3")
                .children(
                  ...themePrefs(h, snap.prefs, change),
                  h.hr.class("border-line"),
                  ...readingPrefs(h, snap.prefs, change),
                  h.p.class("text-note text-ink-2").children("These settings are kept on this device."),
                ),
            ],
          })
        }
        case "shortcuts":
          return shortcutSheet(h, Message.Hide(), { editable: studio.editable, commentable: studio.commentable, owner: snap.role === "owner" })
        case "where":
          return WhereAmI(h, { key: "where", props: { studio, snap, notes, names, cursor, paper: label }, onEmit: { ...hide, Note: ({ id }) => Message.Note({ id }) } })
        case "rename":
          return TextDialog(h, {
            key: "rename",
            props: { title: "Rename project", label: "Name", value: project.name, action: "Rename", maxLength: 200, busy: h.isRunning(Rename), error: m.problem?.message ?? null },
            onEmit: { ...hide, Submitted: ({ value }) => Message.Rename({ name: value }) },
          })
        case "delete":
          return confirm(h, {
            key: "delete",
            title: `Delete "${project.name}"?`,
            text: "Its files, comments and history are deleted for everyone. Export an archive first if you may want it back.",
            action: "Delete project",
            busy: h.isRunning(Delete),
            error: m.problem?.message,
            onConfirm: Message.Delete(),
            onClose: Message.Hide(),
          })
        case "leave":
          return confirm(h, {
            key: "leave",
            title: `Leave "${project.name}"?`,
            text: "You lose access. Your comments and edits stay. An owner can invite you again.",
            action: "Leave project",
            busy: h.isRunning(Leave),
            error: m.problem?.message,
            onConfirm: Message.Leave(),
            onClose: Message.Hide(),
          })
        case null:
          return null
      }
    }
    return h.div.class("contents").children(drawn())
  },
})
