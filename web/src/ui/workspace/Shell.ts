/**
 * The open project: which panes stand where, and what leads from one to the
 * other. Each pane owns its own work; this only holds what they share.
 */
import { Effect, Queue, Schema, Stream } from "effect"
import { Command, Component, Head, Router, Subscription, UiSchema } from "effect/ui"
import { Html, HtmlSubscription } from "effect/ui/html"
import type { Project } from "../../api/api.gen"
import type { Location } from "../../workspace/locations"
import { defaults, type PrefsEdit } from "../../workspace/prefs"
import type { StudioSession } from "../../workspace/session"
import { Go, Routes } from "../Router"
import { AgentPanel } from "./AgentPanel"
import { act, followUp } from "../shared/act"
import { looks, restyle, type Look } from "../shared/appearance"
import { button, iconButton, waiting } from "../shared/controls"
import { focusOn, focusWhenThere, painted, showPassage } from "../shared/dom"
import { plural } from "../shared/format"
import { column } from "../shared/frame"
import { icon, type Icon } from "../shared/icons"
import { manuscriptLabels, rankManuscripts } from "../shared/manuscripts"
import { announce, failure, toast } from "../shared/notifications"
import { opaque } from "../shared/opaque"
import { Problem, request } from "../shared/request"
import { commandOf, issue, onCommand, type CommandId } from "./commands"
import { connectionStrip, stripOf } from "./ConnectionStrip"
import { Dialogs } from "./Dialogs"
import { EditorPane } from "./EditorPane"
import { FileTree } from "./FileTree"
import { arrange, change, clamp, current, initialLayout, limits, loadLayout, saveLayout, sizeOf, toggle, type Layout, type Pane, type Preset } from "./layout"
import { holds, notesOf, rangeOf, type Snapshot } from "./notes"
import { Outline } from "./Outline"
import { errorsOf, lineOf, problemPlace } from "./Problems"
import { focusRegion } from "./regions"
import { ReviewDesk } from "./ReviewDesk"
import { type Names, NamesSchema } from "./ReviewRail"
import { Divider } from "./SplitPane"
import { statusBar } from "./StatusBar"
import { studioOf, VisitSchema, type Told } from "./studio"
import { topBar } from "./TopBar"
import { Cursor } from "./WhereAmI"

const LayoutSchema = opaque<Layout>("Layout")
const Place = opaque<Location>("Location")
const Message = UiSchema.TaggedEnum({
  Told: { told: opaque<Told>("Told") },
  Issue: { id: opaque<CommandId>("CommandId") },
  Resized: { width: Schema.Number, height: Schema.Number },
  Preset: { preset: opaque<Preset>("Preset") },
  Toggle: { pane: opaque<"files" | "source" | "notes">("Pane"), open: Schema.NullOr(Schema.Boolean) },
  /** A note was picked on the paper: the notes come up, the focus stays. */
  ShowNotes: { open: Schema.Boolean },
  Single: { pane: opaque<Pane>("Pane") },
  ResetLayout: {},
  Width: { pane: Schema.Literals(["files", "source", "notes"]), value: Schema.Number, done: Schema.Boolean },
  OutlineHeight: { value: Schema.Number, done: Schema.Boolean },
  ToggleOutline: {},
  Follow: { on: Schema.Boolean },
  Mode: {},
  Look: { look: opaque<Look>("Look") },
  Said: { words: Schema.String },
  EditorRun: { command: Schema.Literals(["find", "goto-line"]) },
  Region: { by: Schema.Literals([1, -1]) },
  Cursor: { cursor: Cursor },
  ShowSource: { range: Place, id: Schema.NullOr(Schema.String) },
  Return: {},
  Jump: {},
  JumpToPaper: {},
  Place: { range: Place, title: Schema.String },
  Note: { id: Schema.String },
  OpenFile: { id: Schema.String, focus: Schema.Boolean },
  Person: { peer: Schema.String },
  Entry: { path: Schema.String, asDefault: Schema.Boolean },
  PreviousEntry: {},
  Problems: { open: Schema.NullOr(Schema.Boolean) },
  Problem: { index: Schema.Number },
  StepProblem: { by: Schema.Literals([1, -1]) },
  SayProblems: { errors: Schema.Number },
  Agent: { open: Schema.NullOr(Schema.Boolean) },
  Late: { late: Schema.Boolean },
  Retry: {},
  Download: {},
  Reload: {},
  ReadAsText: {},
  Changed: { project: opaque<Project>("Project"), words: Schema.NullOr(Schema.String) },
  Refused: { problem: Problem },
  LoadedNames: { names: NamesSchema },
  Gone: {},
  Failed: { message: Schema.String },
})
const none = () => Component.noop
const failed = (message: string) => Message.Failed({ message })
const MakeDefault = Command.make("MakeDefault", { args: { project: Schema.String, path: Schema.String, label: Schema.String } }, ({ project, path, label }) =>
  request(
    "project_update",
    { params: { project }, body: { entrypoint: path } },
    { ok: (project) => Message.Changed({ project, words: `Everyone now starts with ${label}` }), fail: (problem) => Message.Refused({ problem }) },
  ),
)
const LoadNames = Command.make("LoadNames", { args: { project: Schema.String }, mode: "switch" }, ({ project }) =>
  request("members_list", { params: { project } }, { ok: (list) => Message.LoadedNames({ names: Object.fromEntries(list.map((m) => [m.user_id, m.name])) }), fail: () => Component.noop }),
)
const windowSize = Subscription.make("window-size", null, () =>
  Stream.callback<typeof Message.Type>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const stop = new AbortController()
        const tell = () =>
          Queue.offerUnsafe(
            queue,
            Message.Resized({ width: document.documentElement.clientWidth, height: document.documentElement.clientHeight }),
          )
        window.addEventListener("resize", tell, { signal: stop.signal })
        tell()
        return stop
      }),
      (stop) => Effect.sync(() => stop.abort()),
    ).pipe(Effect.andThen(Effect.never)),
  ),
)
const keys = HtmlSubscription.onDocument(
  "keydown",
  (k) => {
    if (k.modal || k.composing || k.defaultPrevented) return undefined
    const id = commandOf(k)
    return id && Message.Issue({ id })
  },
  { preventDefault: true },
)
/** The authors of notes nobody has named yet, such as a guest who joined a moment ago. */
export const strangers = (snap: Snapshot, names: Names) => [
  ...new Set([...snap.threads.flatMap((t) => t.messages.map((m) => m.author)), ...snap.suggestions.map((s) => s.author)].filter((id) => id && !(id in names))),
]
export const labelOf = (snap: Pick<Snapshot, "files" | "entry">) =>
  manuscriptLabels(rankManuscripts([...snap.files.map((f) => f.path), ...(snap.files.some((f) => f.path === snap.entry) ? [] : [snap.entry])]).map((r) => r.path)).get(snap.entry) ?? snap.entry

const LiveSizes = Schema.Struct({
  files: Schema.NullOr(Schema.Number),
  source: Schema.NullOr(Schema.Number),
  notes: Schema.NullOr(Schema.Number),
  outline: Schema.NullOr(Schema.Number),
})
const emptyLiveSizes = { files: null, source: null, notes: null, outline: null }

const Model = Schema.Struct({
  studio: Schema.NullOr(opaque<StudioSession>("Studio")),
  snap: Schema.NullOr(opaque<Snapshot>("Snapshot")),
  project: opaque<Project>("Project"),
  names: NamesSchema,
  /** Authors already asked for, so an unknown one is looked up once. */
  asked: Schema.Array(Schema.String),
  layout: LayoutSchema,
  width: Schema.Number,
  height: Schema.Number,
  outlineOpen: Schema.Boolean,
  /** Live divider drag overrides; committed to prefs only on release. */
  liveSizes: LiveSizes,
  /** The editor is made on first use and then kept. */
  editor: Schema.Boolean,
  cursor: Schema.NullOr(Cursor),
  back: Schema.NullOr(Schema.Struct({ layout: LayoutSchema, top: Schema.Number, id: Schema.NullOr(Schema.String) })),
  recent: Schema.Array(Schema.String),
  /** Says how long the paper is once a manuscript one chose is typeset. */
  awaiting: Schema.Boolean,
  pages: Schema.Number,
  problemsOpen: Schema.Boolean,
  agent: Schema.Boolean,
  problem: Schema.Number,
  saidErrors: Schema.Number,
  late: Schema.Boolean,
})
const sourceShown = (m: typeof Model.Type) => arrange(m.layout, m.width).source

export const Shell = Html.component({
  name: "Shell",
  props: Schema.Struct({ visit: VisitSchema, guest: Schema.Boolean, route: Routes }),
  model: Model,
  message: Message,
}).make({
  init: ($) => {
    const { project, names, me } = $.props.visit
    const width = typeof document === "undefined" ? 1440 : document.documentElement.clientWidth
    const height = typeof document === "undefined" ? 900 : document.documentElement.clientHeight
    const layout = $.props.guest ? initialLayout(project.role) : loadLayout(project.role)
    return {
      studio: null,
      snap: null,
      project,
      names: { ...names, [me.id]: me.name },
      asked: [],
      layout,
      width,
      height,
      outlineOpen: true,
      liveSizes: emptyLiveSizes,
      editor: arrange(layout, width).source,
      cursor: null,
      back: null,
      recent: [],
      awaiting: false,
      pages: 0,
      problemsOpen: false,
      agent: false,
      problem: -1,
      saidErrors: 0,
      late: false,
    }
  },
  head: ({ model }) => [Head.title([model.project.name, model.snap && labelOf(model.snap), "Nisaba"].filter(Boolean).join(", "))],
  subscriptions: ({ props, model }) => [
    studioOf(props.visit, (told) => Message.Told({ told })),
    windowSize,
    keys,
    onCommand({
      write: Message.Preset({ preset: "write" }),
      review: Message.Preset({ preset: "review" }),
      focus: Message.Preset({ preset: "focus" }),
      source: Message.Toggle({ pane: "source", open: null }),
      files: Message.Toggle({ pane: "files", open: null }),
      notes: Message.Toggle({ pane: "notes", open: null }),
      agent: Message.Agent({ open: null }),
      "reset-layout": Message.ResetLayout(),
      "next-region": Message.Region({ by: 1 }),
      "previous-region": Message.Region({ by: -1 }),
      "next-problem": Message.StepProblem({ by: 1 }),
      "previous-problem": Message.StepProblem({ by: -1 }),
      "previous-manuscript": Message.PreviousEntry(),
      jump: Message.Jump(),
      mode: Message.Mode(),
      "theme-light": Message.Look({ look: "theme-light" }),
      "theme-dark": Message.Look({ look: "theme-dark" }),
      "theme-system": Message.Look({ look: "theme-system" }),
      "dim-pages": Message.Look({ look: "dim-pages" }),
      find: Message.EditorRun({ command: "find" }),
      "goto-line": Message.EditorRun({ command: "goto-line" }),
    }),
    ...(model.snap
      ? [
          Subscription.make("problems-settled", [errorsOf(model.snap)], () =>
            Stream.fromEffect(Effect.sleep("2 seconds").pipe(Effect.as(Message.SayProblems({ errors: errorsOf(model.snap!) })))),
          ),
        ]
      : []),
  ],
  update: {
    Told: ($, { told }) => {
      switch (told.type) {
        case "opened":
          told.studio.follow = current($.model.layout).follow
          return $.evolve({ studio: told.studio, snap: told.snap })
        case "changed": {
          const { snap } = told
          const here = Object.fromEntries(snap.people.filter((p) => $.model.names[p.user] !== p.name).map((p) => [p.user, p.name]))
          const names = Object.keys(here).length ? { ...$.model.names, ...here } : $.model.names
          const unknown = strangers(snap, names).filter((id) => !$.model.asked.includes(id))
          const next = $.evolve({ snap, names, ...(unknown.length ? { asked: [...$.model.asked, ...unknown] } : {}), ...(snap.problems.length ? {} : { problemsOpen: false, problem: -1 }) })
          return unknown.length ? next.run(LoadNames.make({ project: $.model.project.id })) : next
        }
        case "pages": {
          const next = $.evolve({ pages: told.count, awaiting: false })
          return $.model.awaiting && $.model.snap ? next.run(announce(`${labelOf($.model.snap)}, ${plural(told.count, "page")}.`)) : next
        }
        case "error":
          return $.evolve({}).run(failure(told.message.replace(/^\w*Error: /, "")))
      }
    },
    Issue: ($, { id }) => $.evolve({}).run(issue(id)),
    Resized: ($, { width, height }) => ($.model.width === width && $.model.height === height ? $.model : $.evolve({ width, height })),
    Preset: ($, { preset }) => {
      const layout = { ...$.model.layout, preset }
      return $.evolve({ layout, back: null, liveSizes: emptyLiveSizes, editor: $.model.editor || arrange(layout, $.model.width).source }).run(applyLayout($.model.studio, layout))
    },
    Toggle: ($, { pane, open }) => {
      const layout = toggle($.model.layout, pane, $.model.width, open ?? undefined)
      const now = arrange(layout, $.model.width)
      const next = $.evolve({ layout, back: null, liveSizes: { ...$.model.liveSizes, [pane]: null }, editor: $.model.editor || now.source }).run(applyLayout($.model.studio, layout))
      const shown = pane === "files" ? now.files !== "none" : pane === "source" ? now.source : now.notes !== "none"
      // Focus never stays in a pane that is gone, and goes into one that covers the paper.
      if (pane === "source") return next.run(shown ? focusOn("#source-pane .cm-content") : focusOn("#source-toggle|[data-desk]"))
      if (pane === "files") return next.run(shown ? focusOn("#files-pane [role=treeitem][tabindex='0']|#files-pane button") : focusOn("#files-button|#source-toggle|[data-desk]"))
      return next.run(shown ? focusOn("#notes-heading") : focusOn("[data-desk]"))
    },
    ShowNotes: ($, { open }) => {
      if ((arrange($.model.layout, $.model.width).notes !== "none") === open) return $.model
      const layout = toggle($.model.layout, "notes", $.model.width, open)
      return $.evolve({ layout, liveSizes: { ...$.model.liveSizes, notes: null } }).run(applyLayout($.model.studio, layout))
    },
    Single: ($, { pane }) => {
      const layout = { ...$.model.layout, single: pane }
      return $.evolve({ layout, back: null, editor: $.model.editor || pane === "source" })
    },
    ResetLayout: ($) => {
      const { studio } = $.model
      const { preset } = $.model.layout
      const layout = { ...change($.model.layout, initialLayout("editor").panes[preset]), single: "paper" as const }
      return $.evolve({ layout, back: null, liveSizes: emptyLiveSizes }).run(
        act(
          "ResetLayout",
          () => studio?.configure((now) => ({ widths: { ...now.widths, [preset]: defaults.widths[preset] }, outlineHeight: defaults.outlineHeight })),
          none,
          failed,
        ),
        applyLayout(studio, layout),
        announce("Layout reset."),
      )
    },
    Width: ($, { pane, value, done }) => {
      const rounded = Math.round(value)
      if (!done) return $.evolve({ liveSizes: { ...$.model.liveSizes, [pane]: rounded } })
      const { studio, layout: { preset } } = $.model
      const liveSizes = { ...$.model.liveSizes, [pane]: null }
      if (!studio) return $.evolve({ liveSizes })
      const edit: PrefsEdit = ({ widths }) => ({ widths: { ...widths, [preset]: { ...widths[preset], [pane]: rounded } } })
      return $.evolve({ back: null, liveSizes }).run(act("Width", () => studio.configure(edit), none, failed))
    },
    OutlineHeight: ($, { value, done }) => {
      const rounded = Math.round(value)
      if (!done) return $.evolve({ liveSizes: { ...$.model.liveSizes, outline: rounded } })
      const { studio } = $.model
      const liveSizes = { ...$.model.liveSizes, outline: null }
      if (!studio) return $.evolve({ liveSizes })
      return $.evolve({ liveSizes }).run(act("OutlineHeight", () => studio.configure(() => ({ outlineHeight: rounded })), none, failed))
    },
    ToggleOutline: ($) => $.evolve({ outlineOpen: !$.model.outlineOpen, liveSizes: { ...$.model.liveSizes, outline: null } }),
    Follow: ($, { on }) => {
      const layout = change($.model.layout, { follow: on })
      return $.evolve({ layout }).run(applyLayout($.model.studio, layout))
    },
    Mode: ($) => {
      const { studio, snap } = $.model
      if (!studio || !snap || !studio.editable) return $.model
      return $.evolve({}).run(act("Mode", () => studio.setSuggesting(!snap.suggesting), none, failed))
    },
    Look: ($, { look }) => {
      const { studio } = $.model
      if (!studio) return $.model
      const { edit, words } = looks[look]
      return $.evolve({}).run(act("Look", () => words(restyle(studio, edit)), (words) => Message.Said({ words }), failed))
    },
    Said: ($, { words }) => $.evolve({}).run(announce(words)),
    EditorRun: ($, { command }) => {
      const { studio } = $.model
      if (!studio) return $.model
      const layout = toggle($.model.layout, "source", $.model.width, true)
      return $.evolve({ layout, editor: true }).run(
        act("EditorRun", () => painted().then(() => {
          studio.focusEditor()
          studio.run(command)
        }), none, failed),
      )
    },
    Region: ($, { by }) => $.evolve({}).run(act("Region", () => focusRegion(by), none, failed)),
    Cursor: ($, { cursor }) => $.evolve({ cursor }),
    ShowSource: ($, { range, id }) => {
      const { studio, snap, layout, width, back } = $.model
      if (!studio || !snap) return $.model
      const was = sourceShown($.model)
      const next = toggle(layout, "source", width, true)
      const top = typeof document === "undefined" ? 0 : (document.querySelector("[data-desk]")?.scrollTop ?? 0)
      const path = snap.files.find((f) => f.id === range.fileId)?.path ?? ""
      const line = lineOf(studio.read(range.fileId) ?? "", range.from)
      return $.evolve({ layout: next, editor: true, back: was ? back : { layout, top, id } }).run(reveal(studio, range, id), announce(`Source, ${path}, line ${line}.`))
    },
    Return: ($) => {
      const { back, studio } = $.model
      if (!back) return $.model
      return $.evolve({ layout: back.layout, back: null }).run(
        applyLayout(studio, back.layout),
        act(
          "Return",
          () =>
            painted().then(() => {
              const desk = document.querySelector("[data-desk]")
              if (desk) desk.scrollTop = back.top
            }),
          none,
          failed,
        ),
        focusOn(back.id ? `#note-${back.id}|[data-desk]` : "[data-desk]"),
      )
    },
    Jump: ($) =>
      $.evolve({}).run(
        act(
          "Jump",
          () => !!document.activeElement?.closest("#source-pane"),
          (inSource): typeof Message.Type => {
            const { snap, cursor } = $.model
            if (inSource) return Message.JumpToPaper()
            const note = snap && notesOf(snap).placed.find((n) => holds(n, snap.activeId))
            if (snap && note) return Message.ShowSource({ range: rangeOf(note, snap), id: note.id })
            return cursor ? Message.ShowSource({ range: cursor.range, id: null }) : Message.Toggle({ pane: "source", open: true })
          },
          failed,
        ),
      ),
    JumpToPaper: ($) => {
      const { studio, cursor, layout, width } = $.model
      if (!studio || !cursor) return $.model
      return $.evolve(sizeOf(width) === "phone" ? { layout: { ...layout, single: "paper" as const } } : { layout }).run(
        act("Locate", () => painted().then(() => studio.locate(cursor.range)), none, failed),
        focusOn("[data-desk]"),
      )
    },
    Place: ($, { range, title }) => {
      const { studio, snap } = $.model
      if (!studio || !snap) return $.model
      if (sourceShown($.model)) return $.evolve({}).run(reveal(studio, range, null))
      if (snap.prefs.previewMode === "text")
        return $.evolve({}).run(
          act(
            "Heading",
            () => {
              const all = [...document.querySelectorAll<HTMLElement>(".text-view :is(h2,h3,h4,h5,h6)")]
              all.find((x) => x.textContent?.trim().endsWith(title.trim()))?.focus()
            },
            none,
            failed,
          ),
        )
      return $.evolve({}).run(act("Locate", () => studio.locate(range), none, failed), focusOn("[data-desk]"))
    },
    Note: ($, { id }) => {
      const { studio, snap } = $.model
      const note = snap && [...notesOf(snap).placed, ...notesOf(snap).unplaced].find((n) => holds(n, id))
      if (!studio || !note) return $.model
      const layout = toggle($.model.layout, "notes", $.model.width, true)
      return $.evolve({ layout }).run(
        act("Activate", () => studio.reveal(rangeOf(note, studio.snapshot()), note.id), none, failed),
        showPassage(note.kind === "comment" ? [note.id] : note.ids),
        focusOn(`#note-${note.id}`),
      )
    },
    OpenFile: ($, { id, focus }) => {
      const { studio, width } = $.model
      if (!studio) return $.model
      const phone = sizeOf(width) === "phone"
      const layout = toggle($.model.layout, "source", width, true)
      const closed = phone || (arrange(layout, width).files === "over" && focus) ? (phone ? layout : change(layout, { files: false })) : layout
      const next = $.evolve({ layout: closed, editor: true }).run(act("OpenFile", () => studio.open(id), none, failed))
      return focus ? next.run(act("FocusEditor", () => painted().then(() => studio.focusEditor()), none, failed)) : next
    },
    Person: ($, { peer }) => {
      const { studio, snap, layout, width } = $.model
      if (!studio || !snap) return $.model
      const person = snap.people.find((p) => p.peer === peer)
      const at = studio.personPlace(peer)
      if (!at) return person ? $.evolve({}).run(announce(`${person.name} has no file open.`)) : $.model
      const phone = sizeOf(width) === "phone"
      const opened = toggle(layout, "source", width, true)
      const closed = phone || arrange(opened, width).files === "over" ? (phone ? opened : change(opened, { files: false })) : opened
      const path = snap.files.find((f) => f.id === at.fileId)?.path ?? ""
      if (!at.range) {
        return $.evolve({ layout: closed, editor: true }).run(
          act("OpenFile", () => studio.open(at.fileId), none, failed),
          act("FocusEditor", () => painted().then(() => studio.focusEditor()), none, failed),
          ...(person ? [announce(`${person.name}, ${path}.`)] : []),
        )
      }
      const line = lineOf(studio.read(at.fileId) ?? "", at.range.from)
      return $.evolve({ layout: closed, editor: true }).run(
        reveal(studio, at.range, null),
        ...(person ? [announce(`${person.name}, ${path}, line ${line}.`)] : []),
      )
    },
    Entry: ($, { path, asDefault }) => {
      const { studio, snap, project } = $.model
      if (!studio || !snap) return $.model
      const label = labelOf({ ...snap, entry: path })
      const moved = path !== snap.entry
      const next = $.evolve(moved ? { recent: [snap.entry, ...$.model.recent.filter((p) => p !== path && p !== snap.entry)].slice(0, 5), awaiting: true } : { awaiting: false }).run(
        ...(moved ? [act("Entry", () => studio.setEntry(path), none, failed)] : []),
        ...(asDefault ? [MakeDefault.make({ project: project.id, path, label })] : []),
      )
      const route = $.props.route
      return moved && Routes.guards.Workspace(route)
        ? next.run(Router.patchSearch(Routes, route, { entry: path === project.entrypoint ? undefined : path }).pipe(Command.asNoop))
        : next
    },
    PreviousEntry: ($) => {
      const [path] = $.model.recent
      return path === undefined
        ? $.evolve({}).run(announce("You have only looked at this manuscript."))
        : $.evolve({}).run(followUp(Message.Entry({ path, asDefault: false })))
    },
    Problems: ($, { open }) => {
      const to = open ?? !$.model.problemsOpen
      const next = $.evolve({ problemsOpen: to, ...(sizeOf($.model.width) === "phone" && to ? { layout: { ...$.model.layout, single: "paper" as const } } : {}) })
      return next.run(focusOn(to ? "#problems button[data-problem]:not([disabled])|#problems button" : "#problems-button"))
    },
    Problem: ($, { index }) => {
      const { studio, snap } = $.model
      const problem = snap?.problems[index]
      if (!studio || !snap || !problem) return $.model
      const at = problemPlace(studio, snap, problem)
      const kind = problem.severity === "error" ? "Error" : "Warning"
      const words = `${kind} ${index + 1} of ${snap.problems.length}: ${problem.message}.`
      if (!at) return $.evolve({ problem: index, problemsOpen: true }).run(announce(words))
      const layout = toggle($.model.layout, "source", $.model.width, true)
      return $.evolve({ problem: index, layout, editor: true }).run(reveal(studio, at.range, null), announce(`${words} ${at.path}, line ${at.line}.`))
    },
    StepProblem: ($, { by }) => {
      const count = $.model.snap?.problems.length ?? 0
      if (!count) return $.evolve({}).run(announce("No problems."))
      const from = $.model.problem < 0 ? (by > 0 ? -1 : 0) : $.model.problem
      return $.evolve({}).run(followUp(Message.Problem({ index: (from + by + count) % count })))
    },
    SayProblems: ($, { errors }) => {
      if (errors === $.model.saidErrors) return $.model
      return $.evolve({ saidErrors: errors }).run(announce(errors ? `${plural(errors, "error")}. Press F8 to go to the first.` : "No errors."))
    },
    // A guest has no account, so no agent. The panel takes the focus itself when it opens.
    Agent: ($, { open }) => {
      if ($.props.guest) return $.model
      const next = $.evolve({ agent: open ?? !$.model.agent })
      return $.model.agent && !(open ?? false) ? next.run(focusOn("#agent|#project-name")) : next
    },
    Late: ($, { late }) => $.evolve({ late }),
    Retry: ($) => $.evolve({}).run(act("Retry", () => $.model.studio?.retry(), none, failed)),
    Download: ($) => $.evolve({}).run(act("Recovery", () => $.model.studio?.recovery(), none, failed)),
    Reload: ($) => $.evolve({}).run(act("Reload", () => location.reload(), none, failed)),
    ReadAsText: ($) => {
      const { studio, snap, layout, width } = $.model
      if (!studio || !snap) return $.model
      return $.evolve(sizeOf(width) === "phone" ? { layout: { ...layout, single: "paper" as const } } : { layout }).run(
        act("ReadAsText", () => studio.configure(() => ({ previewMode: "text" })), none, failed),
        focusWhenThere(".text-view [id^='block-']"),
      )
    },
    Changed: ($, { project, words }) => {
      const next = $.evolve({ project: { ...project, role: $.model.project.role } })
      return words ? next.run(toast(words)) : next
    },
    Refused: ($, { problem }) => $.evolve({}).run(failure(problem.message)),
    LoadedNames: ($, { names }) => {
      const { studio } = $.model
      return $.evolve({ names: { ...$.model.names, ...names } }).run(
        act(
          "Names",
          () => {
            for (const [id, name] of Object.entries(names)) studio?.names.set(id, name)
          },
          none,
          failed,
        ),
      )
    },
    Gone: ($) => $.evolve({}).run(Go.Projects.push().pipe(Command.asNoop)),
    Failed: ($, { message }) => $.evolve({}).run(failure(message)),
  },
  view: (h, m) => {
    const { guest, visit } = h.props
    const { studio, snap, project, layout, width } = m
    if (!studio || !snap)
      return h.main.class("p-8").children(h.h1.class("font-paper text-title font-semibold").attr("tabindex", "-1").children(project.name), waiting(h, "Opening the project…"))
    const { link } = snap.status
    const unsent = studio.unsent
    if (link.kind === "ended" && link.why === "removed")
      return column(h, {
        title: "This project is no longer here for you",
        children: [
          h.p("It was deleted, or your access ended."),
          unsent && h.p("Your last changes were not saved."),
          h.div.class("flex flex-wrap gap-2").children(
            unsent && button(h, { label: "Download my unsent text", icon: "download", variant: "primary", onPress: Message.Download() }),
            !guest && button(h, { label: "Back to projects", variant: unsent ? "secondary" : "primary", onPress: Message.Gone() }),
          ),
        ],
      })
    const size = sizeOf(width),
      phone = size === "phone"
    const now = arrange(layout, width)
    const { preset } = layout
    const bare = preset === "focus" && !phone
    const label = labelOf(snap)
    const notes = notesOf(snap)
    const file = snap.files.find((f) => f.id === snap.fileId)
    const widths = snap.prefs.widths[preset]
    const live = m.liveSizes
    const strip = stripOf(snap.status, m.late, unsent)
    const railed = !bare && !phone && now.files !== "docked"
    const filesWidth = clamp(live.files ?? widths.files, limits.files.min, limits.files.max)
    const notesWidth = size === "tablet" ? limits.notes.min : clamp(live.notes ?? widths.notes, limits.notes.min, limits.notes.max)
    const main = width - (railed ? 40 : 0) - (now.files === "docked" && !phone ? filesWidth + 1 : 0)
    const paperMin = limits.paper.min + (now.notes === "lane" ? notesWidth : 0)
    // Untouched, source and paper share the room equally.
    const half = (main - (now.notes === "lane" ? notesWidth : 0)) / 2
    const sourceMax = Math.max(limits.source.min, main - paperMin)
    const rawSource = live.source ?? widths.source
    const sourceWidth = clamp(rawSource === null ? half : rawSource, Math.min(limits.source.min, half), sourceMax)
    const paneHeight = Math.max(240, m.height - 80)
    const outlineMax = Math.max(limits.outline.min, Math.round(paneHeight * 0.7))
    const outlineHeight = clamp(live.outline ?? snap.prefs.outlineHeight, limits.outline.min, outlineMax)
    const resized = (pane: "files" | "source" | "notes") => ({ value, done }: { value: number; done: boolean }) => Message.Width({ pane, value, done })
    const files = () => [
      FileTree(h, {
        key: "tree",
        props: { studio, snap, entrypoint: project.entrypoint, owner: snap.role === "owner", disk: project.disk_status?.linked ?? false, guest },
        onEmit: { Closed: () => Message.Toggle({ pane: "files", open: false }), OpenFile: ({ id, focus }) => Message.OpenFile({ id, focus }), Entry: ({ path, asDefault }) => Message.Entry({ path, asDefault }) },
      }),
      m.outlineOpen &&
        Divider(h, {
          key: "outline-divider",
          props: {
            orientation: "horizontal",
            name: "Resize files and outline",
            pane: "Outline",
            controls: "outline-pane",
            value: outlineHeight,
            min: limits.outline.min,
            max: outlineMax,
            normal: Math.min(limits.outline.normal, outlineMax),
            total: paneHeight,
            after: true,
          },
          onEmit: { Resized: ({ value, done }) => Message.OutlineHeight({ value, done }), Collapsed: () => Message.ToggleOutline() },
        }),
      Outline(h, {
        key: "outline",
        props: { studio, snap, sourceOpen: now.source, line: now.source ? (m.cursor?.line ?? 0) : 0, open: m.outlineOpen, height: outlineHeight },
        onEmit: { Picked: ({ range, title }) => Message.Place({ range, title }), Toggled: () => Message.ToggleOutline() },
      }),
    ]
    const side = (id: "files" | "history", name: string, i: Icon, onPress: typeof Message.Type) => iconButton(h, { icon: i, label: name, id: id + "-button", onPress })
    const single = (pane: Pane, name: string, i: Icon) =>
      h.button
        .class("flex h-13 flex-1 flex-col items-center justify-center gap-0.5 text-note text-ink-2 aria-pressed:font-bold aria-pressed:text-accent focus-visible:-outline-offset-2")
        .attrs({ type: "button", "aria-pressed": layout.single === pane ? "true" : "false" })
        .on("click", Message.Single({ pane }))
        .children(icon(h, i), name)
    const skip = (words: string, onPress: typeof Message.Type) =>
      h.button
        .class("fixed top-1 left-1 z-50 rounded-control bg-ink px-3 py-2 text-surface not-focus:sr-only")
        .attr("type", "button")
        .on("click", onPress)
        .children(words)
    return h.div.class("flex h-dvh flex-col overflow-hidden").children(
      h.nav.attr("aria-label", "Skip").children(
        skip("Read the paper as text", Message.ReadAsText()),
        skip("Skip to source", Message.Toggle({ pane: "source", open: true })),
        skip("Skip to notes", Message.Toggle({ pane: "notes", open: true })),
      ),
      topBar(h, {
        studio,
        snap,
        project,
        guest,
        agent: m.agent,
        preset,
        size,
        path: now.source ? file?.path : undefined,
        send: (id) => Message.Issue({ id }),
        onPerson: (peer) => Message.Person({ peer }),
        onLate: (late) => Message.Late({ late }),
      }),
      strip && connectionStrip(h, strip, { unsent, retry: Message.Retry(), reload: Message.Reload(), download: Message.Download() }),
      h.div.class("relative flex min-h-0 flex-1").children(
        railed &&
          h.nav.key("strip").class("flex w-10 shrink-0 flex-col items-center gap-1 border-r border-line bg-surface pt-1.5 pointer-coarse:w-12").attr("aria-label", "Project panels").children(
            side("files", "Files and outline", "files", Message.Toggle({ pane: "files", open: null })),
            side("history", "History", "history", Message.Issue({ id: "history" })),
          ),
        now.files !== "none" &&
          h.nav
            .key("files")
            .id("files-pane")
            .class(
              "flex min-h-0 shrink-0 flex-col bg-surface",
              phone && "w-full",
              now.files === "over" && "absolute inset-y-0 left-10 z-6 border-r border-line shadow-float pointer-coarse:left-12",
            )
            .attr("aria-label", "Files and outline")
            .style({ width: phone ? "100%" : `${filesWidth}px` })
            .on("keydown", (k) => (k.key === "Escape" && now.files === "over" ? Message.Toggle({ pane: "files", open: false }) : undefined))
            .children(files()),
        h.main
          .key("main")
          .class("flex min-w-0 flex-1", !now.source && !now.paper && "hidden")
          .children(
            now.files === "docked" &&
              !phone &&
              Divider(h, {
                key: "files-divider",
                props: { name: "Resize files", pane: "Files", controls: "files-pane", value: filesWidth, ...limits.files, total: width, collapsible: true },
                onEmit: { Resized: resized("files"), Collapsed: () => Message.Toggle({ pane: "files", open: false }) },
              }),
            m.editor &&
              h.section
                .key("source")
                .id("source-pane")
                .class("min-w-0 shrink-0", phone && "w-full", !now.source && "hidden")
                .attrs({ "aria-labelledby": "source-heading", inert: now.source ? undefined : "" })
                .style({ width: phone ? "100%" : `${sourceWidth}px` })
                .children(
                  EditorPane(h, {
                    key: "editor",
                    props: { studio, snap, back: m.back !== null, bare },
                    onEmit: { Cursor: (cursor) => Message.Cursor({ cursor: { range: cursor.range, line: cursor.line, column: cursor.column } }), Back: () => Message.Return() },
                  }),
                ),
            now.source &&
              now.paper &&
              Divider(h, {
                key: "source-divider",
                props: { name: "Resize source and paper", pane: "Source", controls: "source-pane", value: sourceWidth, min: Math.min(limits.source.min, sourceMax), max: sourceMax, normal: half, total: main },
                onEmit: { Resized: resized("source"), Collapsed: () => Message.Toggle({ pane: "source", open: false }) },
              }),
            h.section
              .key("paper")
              .id("paper-pane")
              .class("min-w-0 flex-1", !now.paper && "hidden")
              .attr("aria-labelledby", "paper-heading")
              .children(
                ReviewDesk(h, {
                  key: "desk",
                  props: {
                    studio,
                    snap,
                    notes,
                    names: m.names,
                    me: visit.me.id,
                    label,
                    side: now.notes,
                    notesWidth,
                    total: main,
                    sourceOpen: now.source,
                    follow: current(layout).follow,
                    bare,
                    problemsOpen: m.problemsOpen,
                    selected: m.cursor?.range ?? null,
                  },
                  onEmit: {
                    ShowSource: ({ range, id }) => Message.ShowSource({ range, id }),
                    Follow: ({ on }) => Message.Follow({ on }),
                    Notes: ({ open }) => Message.ShowNotes({ open }),
                    Paper: () => (phone ? Message.Single({ pane: "paper" }) : undefined),
                    NotesWidth: resized("notes"),
                    PickProblem: ({ index }) => Message.Problem({ index }),
                    CloseProblems: () => Message.Problems({ open: false }),
                    ShowProblems: () => Message.Problems({ open: true }),
                  },
                }),
              ),
          ),
        m.agent &&
          AgentPanel(h, {
            key: "agent",
            props: { project: project.id, studio, snap, cursor: m.cursor, phone },
            onEmit: { Closed: () => Message.Agent({ open: false }) },
          }),
      ),
      phone
        ? h.nav.class("flex shrink-0 border-t border-line bg-surface").attr("aria-label", "Panes").children(
            single("paper", "Paper", "file"),
            single("notes", `Notes${notes.comments + notes.edits ? ` ${notes.comments + notes.edits}` : ""}`, "comment"),
            single("source", "Source", "source"),
            single("files", "Files", "files"),
          )
        : !bare && statusBar(h, { snap, pages: m.pages, cursor: now.source ? m.cursor : null, open: m.problemsOpen, onProblems: Message.Problems({ open: null }) }),
      Dialogs(h, {
        key: "dialogs",
        props: { studio, snap, notes, project, me: visit.me, guest, names: m.names, label, recent: m.recent, cursor: m.cursor, sourceOpen: now.source },
        onEmit: {
          OpenFile: ({ id }) => Message.OpenFile({ id, focus: true }),
          Place: ({ range }) => Message.ShowSource({ range, id: null }),
          Note: ({ id }) => Message.Note({ id }),
          Entry: ({ path, asDefault }) => Message.Entry({ path, asDefault }),
          Problems: () => Message.Problems({ open: true }),
          Renamed: ({ project }) => Message.Changed({ project, words: null }),
          Gone: () => Message.Gone(),
        },
      }),
    )
  },
})
/** Remembers the layout, and lets the paper follow the cursor as the preset wants it. */
function applyLayout(studio: StudioSession | null, layout: Layout) {
  return act(
    "Layout",
    () => {
      saveLayout(layout)
      if (studio) studio.follow = current(layout).follow
    },
    none,
    failed,
  )
}
/** The editor may be made only now, so the jump waits until it is on the page. */
function reveal(studio: StudioSession, range: Location, id: string | null) {
  return act("Reveal", () => painted().then(() => {
    studio.reveal(range, id ?? undefined)
    studio.focusEditor()
  }), none, failed)
}
