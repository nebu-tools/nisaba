/** The files of the project: an ARIA tree with everything a pointer can do also on the keyboard. */
import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Menu } from "effect/ui/kit"
import { pathProblem } from "../../sync/files"
import type { StudioSession } from "../../workspace/session"
import { act } from "../shared/act"
import { button, choices, confirm, dialog, iconButton, MenuButton, popup, tag, type MenuRow } from "../shared/controls"
import { copyText, focusIfLost, focusOn, rememberFocus, returnFocus } from "../shared/dom"
import { IncomingFiles, pickFiles, windowDrop, type Incoming } from "../shared/files"
import { plural } from "../shared/format"
import { icon } from "../shared/icons"
import { announce, failure, toast } from "../shared/notifications"
import { opaque } from "../shared/opaque"
import { TextDialog } from "../shared/TextDialog"
import { issue } from "./commands"
import type { Snapshot } from "./notes"
import { after, clashes, folderOf, foldersOf, freeName, join, keyOf, navigate, placed, planUpload, rowsOf, typeahead, type Clash, type Row } from "./tree"

const RowSchema = opaque<Row>("Row")
const Open = UiSchema.TaggedEnum({
  New: { folder: Schema.String },
  Move: { row: RowSchema, to: Schema.String },
  Delete: { row: RowSchema },
  Clash: { files: IncomingFiles, folder: Schema.String, paths: Schema.Array(Schema.String), choice: Schema.Literals(["replace", "both", "skip"]) },
})
const Message = UiSchema.TaggedEnum({
  Focused: { key: Schema.String },
  Toggled: { path: Schema.String },
  Key: { key: Schema.String },
  Letter: { letter: Schema.String },
  Activate: { row: RowSchema },
  Menu: { row: Schema.NullOr(RowSchema) },
  Picked: { value: Schema.String },
  Close: {},
  Header: { value: Schema.String },
  Rename: { row: RowSchema },
  RenameTyped: { value: Schema.String },
  RenameDone: { save: Schema.Boolean },
  Show: { what: Open },
  Hide: {},
  Create: { path: Schema.String },
  MoveTo: { to: Schema.String },
  Move: {},
  Delete: {},
  Chosen: { files: IncomingFiles, folder: Schema.String },
  Clash: { choice: Schema.Literals(["replace", "both", "skip"]) },
  Upload: {},
  Uploaded: { count: Schema.Number },
  Dropped: { path: Schema.String, onto: Schema.String },
  Hover: { over: Schema.Boolean },
  Done: { focus: Schema.NullOr(Schema.String), words: Schema.NullOr(Schema.String), open: Schema.NullOr(Schema.String) },
  Refused: { message: Schema.String },
  Failed: { message: Schema.String },
})
const DRAG = "application/x-nisaba-path"
const css = (key: string) => `[data-row="${CSS.escape(key)}"]`
const failed = (message: string) => Message.Failed({ message })
const done = (o: { focus?: string | undefined; words?: string; open?: string }) =>
  Message.Done({ focus: o.focus ?? null, words: o.words ?? null, open: o.open ?? null })
const isTypst = (r: Row) => r.id !== undefined && /\.typ$/i.test(r.path)

async function upload(studio: StudioSession, incoming: readonly Incoming[], existing: Snapshot["files"], folder: string, clash: Clash) {
  const plan = planUpload(incoming, existing, folder, clash)
  // The old files step aside first and go only once the new ones are there.
  const aside = plan.replace.map((id) => ({ id, path: existing.find((f) => f.id === id)!.path }))
  const taken = new Set(existing.map((f) => f.path))
  for (const old of aside) {
    const path = freeName(old.path + ".old", taken)
    taken.add(path)
    studio.move(old.id, path)
  }
  try {
    if (plan.files.length) await studio.upload(plan.files.map(placed))
  } catch (e) {
    for (const old of aside) {
      try {
        studio.move(old.id, old.path)
      } catch {
        /* A new file already has the name. The old one keeps its aside name, so nothing is lost. */
      }
    }
    throw e
  }
  if (aside.length) studio.remove(aside.map((o) => o.id))
  return plan.files.length
}

export const FileTree = Html.component({
  name: "FileTree",
  props: Schema.Struct({
    studio: opaque<StudioSession>("Studio"),
    snap: opaque<Snapshot>("Snapshot"),
    entrypoint: Schema.String,
    owner: Schema.Boolean,
    disk: Schema.Boolean,
    guest: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Struct({
    closed: Schema.Array(Schema.String),
    focused: Schema.String,
    typed: Schema.Struct({ text: Schema.String, at: Schema.Number }),
    menu: Schema.NullOr(RowSchema),
    renaming: Schema.NullOr(Schema.Struct({ row: RowSchema, value: Schema.String, error: Schema.NullOr(Schema.String) })),
    open: Schema.NullOr(Open),
    error: Schema.NullOr(Schema.String),
    busy: Schema.Boolean,
    over: Schema.Boolean,
  }),
  message: Message,
  events: UiSchema.TaggedEnum({ Closed: {}, OpenFile: { id: Schema.String, focus: Schema.Boolean }, Entry: { path: Schema.String, asDefault: Schema.Boolean } }),
}).make({
  init: () => ({ closed: [], focused: "", typed: { text: "", at: 0 }, menu: null, renaming: null, open: null, error: null, busy: false, over: false }),
  subscriptions: ({ props, model }) =>
    props.studio.editable
      ? [
          windowDrop({
            hover: (over) => Message.Hover({ over }),
            drop: (files) => Message.Chosen({ files, folder: targetFolder(props.snap, model.focused) }),
          }),
        ]
      : [],
  update: {
    Focused: ($, { key }) => ($.model.focused === key ? $.model : $.evolve({ focused: key })),
    Toggled: ($, { path }) => $.evolve({ closed: $.model.closed.includes(path) ? $.model.closed.filter((p) => p !== path) : [...$.model.closed, path] }),
    Key: ($, { key }) => {
      const rows = rowsOf($.props.snap.files, new Set($.model.closed))
      const move = navigate(rows, currentKey(rows, $.model.focused, $.props.snap.fileId), key)
      if (!move) return $.model
      if ("toggle" in move) {
        const { closed } = $.model
        return $.evolve({ closed: closed.includes(move.toggle) ? closed.filter((p) => p !== move.toggle) : [...closed, move.toggle] })
      }
      return $.evolve({ focused: move.to }).run(focusOn(css(move.to)))
    },
    Letter: ($, { letter }) => {
      const now = Date.now()
      const text = now - $.model.typed.at < 700 ? $.model.typed.text + letter : letter
      const rows = rowsOf($.props.snap.files, new Set($.model.closed))
      const to = typeahead(rows, currentKey(rows, $.model.focused, $.props.snap.fileId), text)
      const next = $.evolve({ typed: { text, at: now }, ...(to ? { focused: to } : {}) })
      return to ? next.run(focusOn(css(to))) : next
    },
    Activate: ($, { row }) => {
      if (row.id === undefined) return $.evolve({ focused: keyOf(row), closed: row.open ? [...$.model.closed, row.path] : $.model.closed.filter((p) => p !== row.path) })
      if (!row.text) return $.evolve({ focused: keyOf(row) }).run(announce("This file is not text, so it has no source."))
      // The first press opens it and stays in the tree; a second one goes to the source.
      return $.evolve({ focused: keyOf(row) }).emit({ _tag: "OpenFile", id: row.id, focus: row.id === $.props.snap.fileId })
    },
    Menu: ($, { row }) => {
      if (row) return $.evolve({ menu: row, focused: keyOf(row) })
      // Closing by a press elsewhere leaves the focus where the person put it.
      return $.model.menu ? $.evolve({ menu: null }).run(focusIfLost(css(keyOf($.model.menu)))) : $.model
    },
    Picked: ($, { value }) => {
      const row = $.model.menu
      if (!row) return $.model
      const { studio, snap } = $.props
      const next = $.evolve({ menu: null, error: null })
      switch (value) {
        case "open":
          return next.emit({ _tag: "OpenFile", id: row.id!, focus: true })
        case "rename":
          return $.evolve({ menu: null, renaming: { row, value: row.name, error: null } }).run(focusOn("#rename-field"))
        case "duplicate":
          return next.run(
            act(
              "Duplicate",
              () => studio.create(freeName(row.path, new Set(snap.files.map((f) => f.path))), studio.read(row.id!) ?? ""),
              (id) => done({ focus: id, words: "Duplicated." }),
              failed,
            ),
          )
        case "move":
          return $.evolve({ menu: null, error: null, open: Open.Move({ row, to: folderOf(row.path) }) }).run(rememberFocus())
        case "delete":
          return $.evolve({ menu: null, error: null, open: Open.Delete({ row }) }).run(rememberFocus())
        case "entry":
        case "default":
          return next.emit({ _tag: "Entry", path: row.path, asDefault: value === "default" })
        case "copy":
          return next.run(act("CopyPath", () => Effect.runPromise(copyText(row.path)), (ok) => (ok ? done({ words: "Path copied." }) : Message.Failed({ message: "The path could not be copied." })), () => Message.Failed({ message: "The path could not be copied." })))
        case "new":
          return $.evolve({ menu: null, error: null, open: Open.New({ folder: row.path }) }).run(rememberFocus())
        case "upload":
          return next.run(pickFiles((files) => Message.Chosen({ files, folder: row.path })))
      }
      return next
    },
    Close: ($) => $.evolve({}).emit({ _tag: "Closed" }),
    Header: ($, { value }) => {
      const folder = targetFolder($.props.snap, $.model.focused)
      const next = $.evolve({ error: null })
      if (value === "new") return $.evolve({ error: null, open: Open.New({ folder }) }).run(rememberFocus())
      if (value === "upload") return next.run(pickFiles((files) => Message.Chosen({ files, folder })))
      if (value === "upload-folder") return next.run(pickFiles((files) => Message.Chosen({ files, folder }), { folder: true }))
      if (value === "collapse") return $.evolve({ closed: foldersOf($.props.snap.files.map((f) => f.path)) })
      if (value === "github") return next.run(issue("github"))
      if (value === "disk") return next.run(issue("disk"))
      return next
    },
    Rename: ($, { row }) => ($.props.studio.editable ? $.evolve({ renaming: { row, value: row.name, error: null } }).run(focusOn("#rename-field")) : $.model),
    RenameTyped: ($, { value }) => ($.model.renaming ? $.evolve({ renaming: { ...$.model.renaming, value, error: null } }) : $.model),
    RenameDone: ($, { save }) => {
      const r = $.model.renaming
      if (!r) return $.model
      const { studio } = $.props
      const back = focusOn(css(keyOf(r.row)))
      const name = r.value.trim()
      if (!save || name === r.row.name) return $.evolve({ renaming: null }).run(back)
      const to = join(folderOf(r.row.path), name)
      const problem = pathProblem(to)
      if (problem) return $.evolve({ renaming: { ...r, error: problem } })
      const file = r.row.id
      return $.evolve({}).run(
        act(
          "Rename",
          () => (file ? studio.move(file, to) : studio.moveFolder(r.row.path, to)),
          () => done({ focus: file ?? to + "/", words: `Renamed to ${name}.` }),
          (message) => Message.Refused({ message }),
        ),
      )
    },
    Show: ($, { what }) => $.evolve({ open: what, error: null }).run(rememberFocus()),
    Hide: ($) => $.evolve({ open: null, error: null, busy: false }).run(returnFocus("[role=treeitem][tabindex='0']")),
    Create: ($, { path }) => {
      const problem = pathProblem(path)
      if (problem) return $.evolve({ error: problem })
      const { studio } = $.props
      return $.evolve({}).run(act("Create", () => studio.create(path), (id) => done({ focus: id, open: id, words: `Made ${path}.` }), (message) => Message.Refused({ message })))
    },
    MoveTo: ($, { to }) => (Open.guards.Move($.model.open) ? $.evolve({ open: Open.Move({ ...$.model.open, to }), error: null }) : $.model),
    Move: ($) => {
      if (!Open.guards.Move($.model.open)) return $.model
      const { row, to } = $.model.open
      const { studio } = $.props
      const path = join(to, row.name)
      return $.evolve({}).run(
        act(
          "Move",
          () => (row.id ? studio.move(row.id, path) : studio.moveFolder(row.path, path)),
          () => done({ focus: row.id ?? path + "/", words: `Moved to ${to || "the project"}.` }),
          (message) => Message.Refused({ message }),
        ),
      )
    },
    Delete: ($) => {
      if (!Open.guards.Delete($.model.open)) return $.model
      const { row } = $.model.open
      const { studio, snap } = $.props
      const next = after(rowsOf(snap.files, new Set($.model.closed)), keyOf(row))
      return $.evolve({}).run(
        act("Delete", () => studio.remove(inside(snap, row).map((f) => f.id)), () => done({ focus: next, words: `Deleted ${row.name}.` }), (message) => Message.Refused({ message })),
      )
    },
    Chosen: ($, { files, folder }) => {
      if (!files.length) return $.model
      const { snap, studio } = $.props
      const paths = clashes(files, snap.files, folder)
      if (paths.length) return $.evolve({ open: Open.Clash({ files, folder, paths, choice: "both" }), error: null, over: false }).run(rememberFocus())
      return $.evolve({ busy: true, over: false }).run(
        announce("Uploading."),
        act("Upload", () => upload(studio, files, snap.files, folder, "both"), (count) => Message.Uploaded({ count }), failed),
      )
    },
    Clash: ($, { choice }) => (Open.guards.Clash($.model.open) ? $.evolve({ open: Open.Clash({ ...$.model.open, choice }) }) : $.model),
    Upload: ($) => {
      if (!Open.guards.Clash($.model.open)) return $.model
      const { files, folder, choice } = $.model.open
      const { snap, studio } = $.props
      return $.evolve({ open: null, busy: true }).run(
        act("Upload", () => upload(studio, files, snap.files, folder, choice), (count) => Message.Uploaded({ count }), failed),
        returnFocus("[role=treeitem][tabindex='0']"),
      )
    },
    Uploaded: ($, { count }) => $.evolve({ busy: false }).run(toast(count ? `Uploaded ${plural(count, "file")}` : "Nothing was uploaded")),
    Dropped: ($, { path, onto }) => {
      const { snap, studio } = $.props
      const file = snap.files.find((f) => f.path === path)
      const to = join(onto, path.split("/").at(-1)!)
      if (to === path || (!file && (onto === path || onto.startsWith(path + "/")))) return $.model
      return $.evolve({}).run(
        act("Move", () => (file ? studio.move(file.id, to) : studio.moveFolder(path, to)), () => done({ words: `Moved to ${onto || "the project"}.` }), failed),
      )
    },
    Hover: ($, { over }) => $.evolve({ over }),
    Done: ($, { focus, words, open }) => {
      const folders = focus ? foldersOf([$.props.snap.files.find((f) => f.id === focus)?.path ?? focus]) : []
      let next = $.evolve({ open: null, renaming: null, error: null, busy: false, closed: $.model.closed.filter((p) => !folders.includes(p)), ...(focus ? { focused: focus } : {}) })
      if (words) next = next.run(announce(words))
      if (open) return next.emit({ _tag: "OpenFile", id: open, focus: true })
      return focus ? next.run(focusOn(`${css(focus)}|[role=treeitem][tabindex='0']`)) : next
    },
    Refused: ($, { message }) => ($.model.renaming ? $.evolve({ renaming: { ...$.model.renaming, error: message } }) : $.evolve({ error: message, busy: false })),
    Failed: ($, { message }) => $.evolve({ busy: false, open: null }).run(failure(message)),
  },
  view: (h, m) => {
    const { studio, snap, entrypoint, owner, disk, guest } = h.props
    const editable = studio.editable
    const rows = rowsOf(snap.files, new Set(m.closed))
    const now = currentKey(rows, m.focused, snap.fileId)
    const noteCount = new Map<string, number>()
    for (const t of snap.threads) if (!t.resolved) noteCount.set(t.fileId, (noteCount.get(t.fileId) ?? 0) + 1)
    const menuFor = (r: Row): MenuRow[] => [
      ...(r.id && r.text ? [{ value: "open", label: "Open" }] : []),
      ...(isTypst(r)
        ? [
            { value: "entry", label: "Typeset this file", disabled: r.path === snap.entry },
            ...(owner ? [{ value: "default", label: "Make project default", disabled: r.path === entrypoint }] : []),
          ]
        : []),
      ...(editable && !r.id ? [{ value: "new", label: "New file here" }, { value: "upload", label: "Upload here" }] : []),
      ...(editable
        ? [
            { value: "rename", label: "Rename", hint: "F2", line: true },
            ...(r.id && r.text ? [{ value: "duplicate", label: "Duplicate" }] : []),
            { value: "move", label: "Move to" },
          ]
        : []),
      { value: "copy", label: "Copy path" },
      ...(editable ? [{ value: "delete", label: "Delete", hint: "Del", danger: true, line: true }] : []),
    ]
    const treeRow = (r: Row) => {
      const key = keyOf(r)
      const selected = r.id !== undefined && r.id === snap.fileId
      const isEntry = r.path === snap.entry,
        isDefault = r.path === entrypoint
      const count = r.id ? (noteCount.get(r.id) ?? 0) : 0
      const renaming = m.renaming && keyOf(m.renaming.row) === key ? m.renaming : undefined
      let row = h.div
        .key(key)
        .class(
          "group relative flex cursor-default items-center gap-1 pr-1 focus-visible:-outline-offset-2",
          selected ? "bg-accent-soft font-bold" : "hover:bg-sunken",
          renaming?.error ? "flex-wrap" : "h-7 pointer-coarse:h-11",
        )
        .style({ paddingInlineStart: `${8 + (r.level - 1) * 16}px` })
        .attrs({
          role: "treeitem",
          id: `row-${key}`,
          "data-row": key,
          tabindex: key === now ? "0" : "-1",
          "aria-level": String(r.level),
          "aria-setsize": String(r.size),
          "aria-posinset": String(r.pos),
          "aria-expanded": r.open === undefined ? undefined : r.open ? "true" : "false",
          "aria-selected": selected ? "true" : "false",
          "aria-description": [isEntry && "typeset now", count > 0 && plural(count, "note"), r.conflict && "another file has the same name"].filter(Boolean).join(", ") || undefined,
          title: r.path,
        })
        .on("focus", Message.Focused({ key }))
        .on("click", () => (renaming ? undefined : Message.Activate({ row: r })))
        .on("contextmenu", Message.Menu({ row: r }), { preventDefault: true })
      if (editable && !renaming) {
        row = row.draggable({ [DRAG]: r.path }, { effectAllowed: "move" })
        if (r.id === undefined) row = row.dropTarget({ accepts: [DRAG], dropEffect: "move" }).on("drop", ({ data }) => (data[DRAG] ? Message.Dropped({ path: data[DRAG], onto: r.path }) : undefined))
      }
      return row.children(
        r.open === undefined
          ? h.span.class("text-ink-3").children(icon(h, "file"))
          : h.span.class("text-ink-2").children(icon(h, r.open ? "down" : "next")),
        renaming
          ? h.input
              .id("rename-field")
              .class("h-6 min-w-0 flex-1 rounded-control border border-line-strong bg-raised px-1 font-normal text-ink")
              .attrs({ "aria-label": `New name for ${r.name}`, "aria-invalid": renaming.error ? "true" : undefined, "aria-describedby": renaming.error ? "rename-error" : undefined, autocomplete: "off", spellcheck: "false" })
              .value(renaming.value)
              .on("input", ({ value }) => Message.RenameTyped({ value }))
              .on("blur", Message.RenameDone({ save: false }))
              .on("keydown", (k) => (k.composing ? undefined : k.key === "Enter" ? Message.RenameDone({ save: true }) : k.key === "Escape" ? Message.RenameDone({ save: false }) : undefined))
          : h.span.class("min-w-0 flex-1 truncate").children(r.name),
        renaming?.error && h.p.id("rename-error").class("w-full pb-1 text-note font-normal text-bad").attr("role", "alert").children(renaming.error),
        !renaming && r.conflict && h.span.class("text-warn").children(icon(h, "warning")),
        !renaming && count > 0 && h.span.class("text-note font-normal text-ink-2 tabular-nums").children(String(count)),
        !renaming && (isDefault || isEntry) && tag(h, isDefault ? "Default" : "Entry"),
        !renaming &&
          // With a mouse it lies over the end of the row, so the name keeps that room. On touch it has its own.
          h.button
            .class("absolute top-0.5 right-1 grid size-6 shrink-0 place-items-center rounded-control bg-raised text-ink-2 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 hover:text-ink pointer-coarse:static pointer-coarse:size-11 pointer-coarse:bg-transparent pointer-coarse:opacity-100")
            .attrs({ type: "button", tabindex: "-1", "aria-hidden": "true", "data-more": key })
            .on("click", Message.Menu({ row: r }), { preventDefault: true })
            .children(icon(h, "more")),
      )
    }
    const menuRows = m.menu ? menuFor(m.menu) : []
    return h.div.class("relative flex min-h-0 flex-1 flex-col").children(
      h.div
        .class("flex h-9.5 shrink-0 items-center gap-0.5 border-b border-line pr-1 pl-3 pointer-coarse:h-12")
        .children(
          h.h2.class("flex-1 font-bold").children("Files"),
          editable && iconButton(h, { icon: "newFile", label: "New file", onPress: Message.Header({ value: "new" }) }),
          editable && iconButton(h, { icon: "upload", label: "Upload files", onPress: Message.Header({ value: "upload" }) }),
          MenuButton(h, {
            key: "files-menu",
            props: {
              label: "More for files",
              icon: "more",
              iconOnly: true,
              align: "end",
              items: [
                ...(editable ? [{ value: "upload-folder", label: "Upload folder" }] : []),
                ...(!guest ? [{ value: "github", label: "GitHub sync" }] : []),
                ...(editable && disk ? [{ value: "disk", label: "Reconcile from disk" }] : []),
                { value: "collapse", label: "Collapse all" },
              ],
            },
            onEmit: { Picked: ({ value }) => Message.Header({ value }) },
          }),
          iconButton(h, { icon: "close", label: "Close files", shortcut: "Mod+B", onPress: Message.Close() }),
        ),
      (m.over || m.busy) &&
        h.p
          .class("shrink-0 bg-accent-soft px-3 py-1 text-note")
          .attr("role", "status")
          .children(m.busy ? "Uploading…" : `Drop to upload to ${targetFolder(snap, m.focused) || "the project"}`),
      h.p.id("tree-help").class("sr-only").children("Shift+F10 opens the menu of a file. F2 renames, Delete deletes."),
      rows.length === 0 && h.p.class("p-3 text-ink-2").children(editable ? "No files yet. Make one, or drop files here." : "No files yet."),
      h.div
        .class("min-h-0 flex-1 overflow-y-auto py-1")
        .children(
          h.div
            .class("min-h-full")
            .attrs({ role: rows.length ? "tree" : undefined, "aria-label": rows.length ? "Files" : undefined, "aria-describedby": rows.length ? "tree-help" : undefined })
            .dropTarget({ accepts: [DRAG], dropEffect: "move" })
            .on("drop", ({ data }) => (data[DRAG] ? Message.Dropped({ path: data[DRAG], onto: "" }) : undefined))
            .on(
              "keydown",
              (k) => {
                if (k.editable || k.composing || k.ctrl || k.meta || k.alt) return undefined
                const row = rows.find((r) => keyOf(r) === now)
                if (!row) return undefined
                if (k.key === "F10" && k.shift) return Message.Menu({ row })
                if (k.key === "ContextMenu") return Message.Menu({ row })
                if (k.key === "Enter" || k.key === " ") return Message.Activate({ row })
                if (k.key === "F2") return editable ? Message.Rename({ row }) : undefined
                if (k.key === "Delete") return editable ? Message.Show({ what: Open.Delete({ row }) }) : undefined
                if (/^(Arrow|Home$|End$)/.test(k.key)) return Message.Key({ key: k.key })
                return k.key.length === 1 ? Message.Letter({ letter: k.key }) : undefined
              },
              { preventDefault: true },
            )
            .children(rows.map(treeRow)),
        ),
      m.menu &&
        Menu(h, {
          key: "row-menu",
          props: { open: true, side: "bottom", align: "start", sideOffset: 0, anchor: `row-${keyOf(m.menu)}`, items: menuRows.map((i) => ({ value: i.value, label: i.label, disabled: i.disabled ?? false })) },
          onEmit: {
            Highlighted: () => undefined,
            RequestedQuery: () => undefined,
            Settled: () => undefined,
            RequestedOpen: () => undefined,
            RequestedClose: () => Message.Menu({ row: null }),
            Picked: ({ value }) => Message.Picked({ value }),
          },
          view: (menu) =>
            menu.positioner(h.div.class("m-0 overflow-visible border-0 bg-transparent p-0")).children(
              menu.popup(h.div.class(popup, "min-w-52")).attr("aria-label", m.menu!.name).children(
                menuRows.flatMap((i) => [
                  i.line && menu.separator(h.div.key("line-" + i.value).class("my-1 border-t border-line")),
                  menu
                    .item({
                      element: h.div.class(
                        "flex min-h-7.5 cursor-default items-center gap-2 rounded-control px-2 outline-none data-[highlighted]:bg-accent-soft data-[disabled]:text-ink-3 pointer-coarse:min-h-11",
                        i.danger && "text-bad",
                      ),
                      value: i.value,
                    })
                    .children(h.span.class("flex-1").children(i.label), i.hint && h.span.class("text-note text-ink-3").children(i.hint)),
                ]),
              ),
            ),
        }),
      m.open &&
        Open.match(m.open, {
          New: ({ folder }) =>
            TextDialog(h, {
              key: "new-file",
              props: { title: "New file", label: "Path", value: folder ? folder + "/" : "", action: "Create file", hint: "Folders come from the path, as in chapters/intro.typ.", error: m.error },
              onEmit: { Submitted: ({ value }) => Message.Create({ path: value }), Closed: () => Message.Hide() },
            }),
          Move: ({ row, to }) => {
            const folders = ["", ...foldersOf(snap.files.map((f) => f.path)).filter((f) => row.id !== undefined || (f !== row.path && !f.startsWith(row.path + "/")))]
            return dialog(h, {
              key: "move",
              title: `Move ${row.name}`,
              width: "narrow",
              onClose: Message.Hide(),
              body: [
                choices(h, { key: "folders", label: "Move to", value: to, items: folders.map((f) => ({ value: f, label: f || "The project itself" })), onPick: (to) => Message.MoveTo({ to }) }),
                m.error && h.p.class("mt-2 text-bad").attr("role", "alert").children(m.error),
              ],
              footer: [
                button(h, { label: "Cancel", onPress: Message.Hide() }),
                button(h, { label: "Move here", variant: "primary", disabled: to === folderOf(row.path), onPress: Message.Move() }),
              ],
            })
          },
          Delete: ({ row }) => {
            const all = inside(snap, row)
            const notes = all.reduce((n, f) => n + (noteCount.get(f.id) ?? 0), 0)
            return confirm(h, {
              key: "delete-file",
              title: `Delete ${row.name}?`,
              text: [
                row.id === undefined && `This deletes ${plural(all.length, "file")}.`,
                all.some((f) => f.path === entrypoint) && "This is the project default. Choose another one afterwards, or the project opens without a paper.",
                notes > 0 && `${plural(notes, "comment")} on it will show as removed.`,
                "You can bring it back from History.",
              ]
                .filter(Boolean)
                .join(" "),
              action: "Delete",
              error: m.error,
              onConfirm: Message.Delete(),
              onClose: Message.Hide(),
            })
          },
          Clash: ({ paths, choice }) =>
            dialog(h, {
              key: "clash",
              title: paths.length === 1 ? "This file is already here" : `${paths.length} of these files are already here`,
              width: "narrow",
              onClose: Message.Hide(),
              body: [
                h.ul.class("mb-3 max-h-32 overflow-y-auto font-source text-note").children(paths.map((p) => h.li.key(p).class("break-all").children(p))),
                choices(h, {
                  key: "clash",
                  label: "What to do with them",
                  value: choice,
                  items: [
                    { value: "both", label: "Keep both", hint: "The new ones get a number." },
                    { value: "replace", label: "Replace", hint: "The old files go, with the comments on them." },
                    { value: "skip", label: "Skip", hint: "Upload only the files that are new." },
                  ],
                  onPick: (choice) => Message.Clash({ choice }),
                }),
              ],
              footer: [button(h, { label: "Cancel", onPress: Message.Hide() }), button(h, { label: "Upload", variant: "primary", onPress: Message.Upload() })],
            }),
        }),
    )
  },
})
const inside = (snap: Snapshot, row: Row) => (row.id ? snap.files.filter((f) => f.id === row.id) : snap.files.filter((f) => f.path.startsWith(row.path + "/")))
/** The row in the tab order: where the focus was, else the open file, else the first one. */
const currentKey = (rows: readonly Row[], focused: string, fileId: string | undefined) => {
  const has = (key: string | undefined) => rows.some((r) => keyOf(r) === key)
  return has(focused) ? focused : has(fileId) ? fileId! : rows[0] ? keyOf(rows[0]) : ""
}
/** New files go beside the row the person was on. */
function targetFolder(snap: Snapshot, focused: string) {
  if (focused.endsWith("/")) return focused.slice(0, -1)
  return folderOf(snap.files.find((f) => f.id === focused)?.path ?? "")
}
