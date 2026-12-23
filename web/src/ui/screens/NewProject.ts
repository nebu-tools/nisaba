/** Starts a project from a folder, a few files, or nothing; or from a Nisaba archive. */
import { Effect, Schema } from "effect"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { LIMITS } from "../../api/api.gen"
import { button, choices, dialog, errorLine, textField, waiting } from "../shared/controls"
import { focusOn } from "../shared/dom"
import { IncomingFiles, pickFiles, readFolder, toImport, type Folder } from "../shared/files"
import { bytes, plural } from "../shared/format"
import { manuscriptLabels } from "../shared/manuscripts"
import { opaque } from "../shared/opaque"
import { at, general, Problem, problem, request } from "../shared/request"

const FolderSchema = opaque<Folder>("Folder")
const Message = UiSchema.TaggedEnum({
  Typed: { field: Schema.Literals(["name", "disk", "find"]), value: Schema.String },
  Choose: { folder: Schema.Boolean },
  Chosen: { files: IncomingFiles },
  Read: { folder: FolderSchema },
  PickedEntry: { path: Schema.String },
  ShowOthers: {},
  Submitted: {},
  Created: { id: Schema.String },
  Failed: { problem: Problem },
  Close: {},
})
const Read = Command.make("ReadFolder", { args: { files: IncomingFiles }, mode: "switch" }, ({ files }) =>
  Effect.promise(() => readFolder(files)).pipe(Effect.map((folder) => Message.Read({ folder }))),
)
const Create = Command.make(
  "CreateProject",
  { args: { name: Schema.String, files: IncomingFiles, entry: Schema.String, disk: Schema.String } },
  ({ name, files, entry, disk }) =>
    Effect.promise(() => toImport(files)).pipe(
      Effect.flatMap((list) =>
        request(
          "project_create",
          { body: { name, ...(list.length ? { files: list } : {}), ...(entry ? { entrypoint: entry } : {}), ...(disk ? { disk_path: disk } : {}) } },
          { ok: (p) => Message.Created({ id: p.id }), fail: (problem) => Message.Failed({ problem }) },
        ),
      ),
    ),
)

export const NewProject = Html.component({
  name: "NewProject",
  props: Schema.Struct({ files: IncomingFiles }),
  model: Schema.Struct({
    name: Schema.String,
    named: Schema.Boolean,
    disk: Schema.String,
    folder: Schema.NullOr(FolderSchema),
    entry: Schema.String,
    others: Schema.Boolean,
    find: Schema.String,
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  events: UiSchema.TaggedEnum({ Closed: {}, Created: { id: Schema.String } }),
}).make({
  init: ($) => {
    const start = $.set({ name: "", named: false, disk: "", folder: null, entry: "", others: false, find: "", problem: null })
    return $.props.files.length ? start.run(Read.make({ files: $.props.files })) : start
  },
  update: {
    Typed: ($, { field, value }) => (field === "name" ? $.evolve({ name: value, named: true }) : $.evolve({ [field]: value })),
    Choose: ($, { folder }) => $.evolve({}).run(pickFiles((files) => Message.Chosen({ files }), { folder })),
    Chosen: ($, { files }) => (files.length ? $.evolve({}).run(Read.make({ files })) : $.model),
    Read: ($, { folder }) =>
      $.evolve({
        folder,
        entry: folder.manuscripts[0] ?? "",
        others: false,
        find: "",
        problem: null,
        name: $.model.named && $.model.name ? $.model.name : (folder.name ?? $.model.name),
      }),
    PickedEntry: ($, { path }) => $.evolve({ entry: path }),
    ShowOthers: ($) => $.evolve({ others: true }),
    Submitted: ($) => {
      const { name, folder, entry, disk } = $.model
      if (!name.trim()) return $.evolve({ problem: problem("Give the project a name.", "name") }).run(focusOn("[data-field=name]"))
      return $.evolve({ problem: null }).run(Create.make({ name: name.trim(), files: folder?.files ?? [], entry, disk: disk.trim() }))
    },
    Created: ($, { id }) => $.evolve({}).emit({ _tag: "Created", id }),
    Failed: ($, { problem }) => $.evolve({ problem }).run(focusOn("[role=dialog] [aria-invalid=true]|[role=dialog] [role=alert]")),
    Close: ($) => $.evolve({}).emit({ _tag: "Closed" }),
  },
  view: (h, m) => {
    const f = m.folder
    const found = f ? [...f.manuscripts, ...(m.others ? f.others : [])] : []
    const labels = manuscriptLabels(found)
    const needle = m.find.trim().toLowerCase()
    const shown = found.filter((p) => p === m.entry || p.toLowerCase().includes(needle))
    const busy = h.isRunning(Create)
    return dialog(h, {
      key: "new",
      title: "New project",
      onClose: Message.Close(),
      body: [
        h.form
          .id("new-project")
          .class("flex flex-col gap-5")
          .on("submit", Message.Submitted(), { preventDefault: true })
          .children(
            textField(h, {
              key: "name",
              label: "Name",
              value: m.name,
              maxLength: LIMITS.projectNameMaxChars,
              error: at(m.problem, "name"),
              onUpdate: (value) => Message.Typed({ field: "name", value }),
            }),
            h.div.class("flex flex-col gap-1").children(
              h.h3.class("font-bold").children("Files"),
              h.p
                .class("text-ink-2")
                .children(
                  f
                    ? `${plural(f.files.length, "file")}, ${bytes(f.size)}${f.skipped ? `. ${plural(f.skipped, "file")} skipped.` : ""}`
                    : "Optional. Without files, the project starts with an empty paper.",
                ),
              h.div.class("flex flex-wrap gap-2").children(
                button(h, { label: f ? "Choose another folder" : "Choose a folder", icon: "files", onPress: Message.Choose({ folder: true }) }),
                button(h, { label: "Choose files", icon: "file", onPress: Message.Choose({ folder: false }) }),
              ),
              h.isRunning(Read) && waiting(h, "Reading the files…"),
            ),
            f &&
              h.div.class("flex flex-col gap-1.5").children(
                h.h3.class("font-bold").children("Manuscripts found"),
                found.length === 0
                  ? h.p.class("text-ink-2").children("No Typst file here to typeset. Choose another folder, or start with an empty paper.")
                  : h.div(
                      found.length > 8 &&
                        textField(h, {
                          key: "find",
                          label: "Find a manuscript",
                          hideLabel: true,
                          type: "search",
                          placeholder: "Find a manuscript",
                          value: m.find,
                          onUpdate: (value) => Message.Typed({ field: "find", value }),
                        }),
                      h.div.class("max-h-56 overflow-y-auto").children(
                        choices(h, {
                          key: "entry",
                          label: "Manuscript to open first",
                          value: m.entry,
                          items: shown.map((path) => ({ value: path, label: labels.get(path) ?? path, ...(labels.get(path) === path ? {} : { hint: path }) })),
                          onPick: (path) => Message.PickedEntry({ path }),
                        }),
                      ),
                    ),
                !m.others && f.others.length > 0 && h.div(button(h, { label: "Choose another file", variant: "quiet", onPress: Message.ShowOthers() })),
                found.length > 0 && h.p.class("text-note text-ink-2").children("Nisaba opens the selected one first. Everyone can switch at any time."),
              ),
            h.details(
              h.summary.class("cursor-default text-accent").children("Link a folder on the server"),
              h.div.class("pt-2").children(
                textField(h, {
                  key: "disk",
                  label: "Folder on disk",
                  value: m.disk,
                  placeholder: "papers/jet-sheaves",
                  hint: "A path inside the server's project folder. The administrator sets that folder.",
                  error: at(m.problem, "disk_path"),
                  onUpdate: (value) => Message.Typed({ field: "disk", value }),
                }),
              ),
            ),
            general(m.problem, "name", "disk_path") && errorLine(h, m.problem!.message),
          ),
      ],
      footer: [
        button(h, { label: "Cancel", onPress: Message.Close() }),
        button(h, { label: "Create project", variant: "primary", onPress: Message.Submitted(), busy }),
      ],
    })
  },
})

// ---- Archive -------------------------------------------------------------------

const ArchiveMessage = UiSchema.TaggedEnum({
  Typed: { value: Schema.String },
  Choose: {},
  Chosen: { files: IncomingFiles },
  Submitted: {},
  Imported: { id: Schema.String },
  Failed: { problem: Problem },
  Close: {},
})
const ImportArchive = Command.make("ImportArchive", { args: { files: IncomingFiles, name: Schema.String } }, ({ files, name }) =>
  request(
    "project_import",
    { query: name ? { name } : {}, body: files[0]!.file },
    { ok: (p) => ArchiveMessage.Imported({ id: p.id }), fail: (problem) => ArchiveMessage.Failed({ problem }) },
  ),
)
export const ArchiveDialog = Html.component({
  name: "ArchiveDialog",
  props: Schema.Struct({ files: IncomingFiles }),
  model: Schema.Struct({ files: IncomingFiles, name: Schema.String, problem: Schema.NullOr(Problem) }),
  message: ArchiveMessage,
  events: UiSchema.TaggedEnum({ Closed: {}, Created: { id: Schema.String } }),
}).make({
  init: ($) => ({ files: $.props.files, name: "", problem: null }),
  update: {
    Typed: ($, { value }) => $.evolve({ name: value }),
    Choose: ($) => $.evolve({}).run(pickFiles((files) => ArchiveMessage.Chosen({ files }), { accept: ".zip" })),
    Chosen: ($, { files }) => (files.length ? $.evolve({ files: files.slice(0, 1), problem: null }) : $.model),
    Submitted: ($) =>
      $.model.files.length
        ? $.evolve({ problem: null }).run(ImportArchive.make({ files: $.model.files, name: $.model.name.trim() }))
        : $.evolve({ problem: problem("Choose an archive first.") }),
    Imported: ($, { id }) => $.evolve({}).emit({ _tag: "Created", id }),
    Failed: ($, { problem }) => $.evolve({ problem }),
    Close: ($) => $.evolve({}).emit({ _tag: "Closed" }),
  },
  view: (h, m) => {
    const file = m.files[0]?.file
    return dialog(h, {
      key: "archive",
      title: "Import archive",
      onClose: ArchiveMessage.Close(),
      body: [
        h.form
          .class("flex flex-col gap-4")
          .on("submit", ArchiveMessage.Submitted(), { preventDefault: true })
          .children(
            h.p("A .zip that Nisaba exported, or any folder of Typst files as a .zip."),
            h.div.class("flex flex-wrap items-center gap-3").children(
              button(h, { label: file ? "Choose another archive" : "Choose an archive", icon: "upload", onPress: ArchiveMessage.Choose() }),
              file && h.span.class("break-all").children(`${file.name}, ${bytes(file.size)}`),
            ),
            textField(h, {
              key: "archive-name",
              label: "Name, optional",
              value: m.name,
              hint: "Without one, the project keeps the name in the archive.",
              maxLength: LIMITS.projectNameMaxChars,
              error: at(m.problem, "name"),
              onUpdate: (value) => ArchiveMessage.Typed({ value }),
            }),
            general(m.problem, "name") && errorLine(h, m.problem!.message),
          ),
      ],
      footer: [
        button(h, { label: "Cancel", onPress: ArchiveMessage.Close() }),
        button(h, {
          label: "Import archive",
          variant: "primary",
          onPress: ArchiveMessage.Submitted(),
          busy: h.isRunning(ImportArchive),
          blocked: file ? undefined : "Choose an archive first.",
        }),
      ],
    })
  },
})
