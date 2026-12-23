/** Brings the project and its folder on disk together, one decision per file. */
import { Schema } from "effect"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import type { DiskFileChange, DiskResolutionAction, DiskStatus, Project } from "../../api/api.gen"
import { button, dialog, errorLine, segmented, tag, waiting } from "../shared/controls"
import { diffView } from "../shared/diffView"
import { plural } from "../shared/format"
import { toast } from "../shared/notifications"
import { opaque } from "../shared/opaque"
import { Problem, request } from "../shared/request"

const Status = opaque<DiskStatus>("DiskStatus")
type Choices = Readonly<Record<string, DiskResolutionAction>>
const Message = UiSchema.TaggedEnum({
  Loaded: { status: Status },
  Failed: { problem: Problem },
  Chose: { path: Schema.String, action: Schema.Literals(["use_disk", "keep_nisaba", "delete"]) },
  Compare: { path: Schema.NullOr(Schema.String) },
  Apply: {},
  Applied: { count: Schema.Number },
  Close: {},
})
const Load = Command.make("DiskStatus", { args: { project: Schema.String } }, ({ project }) =>
  request("disk_status", { params: { project } }, { ok: (status) => Message.Loaded({ status }), fail: (problem) => Message.Failed({ problem }) }),
)
const Apply = Command.make("Reconcile", { args: { project: Schema.String, choices: opaque<Choices>("Choices") } }, ({ project, choices }) =>
  request(
    "disk_reconcile",
    { params: { project }, body: { resolutions: Object.entries(choices).map(([path, action]) => ({ path, action })) } },
    { ok: (r) => Message.Applied({ count: r.applied }), fail: (problem) => Message.Failed({ problem }) },
  ),
)
/** Only a file changed on both sides has no default: nobody can guess which is right. */
export const defaultChoices = (changes: readonly Pick<DiskFileChange, "path" | "status">[]): Choices =>
  Object.fromEntries(
    changes.flatMap(({ path, status }): [string, DiskResolutionAction][] =>
      status === "modified_in_both" ? [] : [[path, status === "deleted_on_disk" ? "keep_nisaba" : "use_disk"]],
    ),
  )
const words = {
  modified_in_both: "Changed in both",
  modified_on_disk: "Changed on disk",
  added_on_disk: "New on disk",
  deleted_on_disk: "Deleted on disk",
} as const

export const DiskReconcileModal = Html.component({
  name: "DiskReconcileModal",
  props: Schema.Struct({ project: opaque<Project>("Project") }),
  model: Schema.Struct({
    status: Schema.NullOr(Status),
    choices: opaque<Choices>("Choices"),
    compare: Schema.NullOr(Schema.String),
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  events: UiSchema.TaggedEnum({ Closed: {}, Applied: {} }),
}).make({
  init: ($) => $.set({ status: null, choices: {}, compare: null, problem: null }).run(Load.make({ project: $.props.project.id })),
  update: {
    Loaded: ($, { status }) => $.evolve({ status, choices: defaultChoices(status.changes) }),
    Failed: ($, { problem }) => $.evolve({ problem }),
    Chose: ($, { path, action }) => $.evolve({ choices: { ...$.model.choices, [path]: action } }),
    Compare: ($, { path }) => $.evolve({ compare: $.model.compare === path ? null : path }),
    Apply: ($) => $.evolve({ problem: null }).run(Apply.make({ project: $.props.project.id, choices: $.model.choices })),
    Applied: ($, { count }) =>
      $.evolve({})
        .run(toast(count ? `${plural(count, "file")} updated from disk` : "Nisaba and the folder agree"))
        .emit({ _tag: "Applied" }),
    Close: ($) => $.evolve({}).emit({ _tag: "Closed" }),
  },
  view: (h, m) => {
    const changes = m.status?.changes ?? []
    const writer = h.props.project.role === "owner" || h.props.project.role === "editor"
    const open = changes.filter((c) => !m.choices[c.path]).length
    return dialog(h, {
      key: "reconcile",
      title: m.status ? (changes.length ? `${plural(changes.length, "file")} changed on disk` : "Reconcile from disk") : "Reconcile from disk",
      width: "wide",
      onClose: Message.Close(),
      body: [
        m.problem && errorLine(h, m.problem.message),
        !m.status && !m.problem && waiting(h, "Comparing with the folder…"),
        m.status && !m.status.linked && h.p("This project has no folder on disk."),
        m.status?.linked === true && changes.length === 0 && h.p("In sync. The project and its folder hold the same files."),
        m.status?.linked === true && h.p.class("mb-3 font-source text-note text-ink-2 break-all").children(m.status.directory),
        changes.length > 0 &&
          h.ul(
            changes.map((c) =>
              h.li
                .key(c.path)
                .class("border-b border-line py-2.5")
                .children(
                  h.div.class("flex flex-wrap items-center gap-x-3 gap-y-1.5").children(
                    h.span.class("min-w-0 flex-1 basis-60 font-source text-source break-all").children(c.path),
                    tag(h, words[c.status]),
                    writer &&
                      segmented(h, {
                        key: "side",
                        label: `Keep for ${c.path}`,
                        value: m.choices[c.path] ?? ("" as DiskResolutionAction),
                        items:
                          c.status === "added_on_disk"
                            ? [
                                { value: "use_disk", label: "Add" },
                                { value: "keep_nisaba", label: "Leave out" },
                              ]
                            : c.status === "deleted_on_disk"
                              ? [
                                  { value: "keep_nisaba", label: "Keep" },
                                  { value: "delete", label: "Delete" },
                                ]
                              : [
                                  { value: "keep_nisaba", label: "Nisaba" },
                                  { value: "use_disk", label: "Disk" },
                                ],
                        onPick: (action) => Message.Chose({ path: c.path, action }),
                      }),
                    c.is_binary
                      ? h.span.class("text-note text-ink-2").children("Not a text file")
                      : button(h, {
                          label: m.compare === c.path ? "Hide" : "Compare",
                          name: `${m.compare === c.path ? "Hide" : "Compare"} ${c.path}`,
                          variant: "quiet",
                          onPress: Message.Compare({ path: c.path }),
                        }),
                  ),
                  m.compare === c.path &&
                    h.div.class("mt-2 grid gap-2 tablet:grid-cols-2").children(
                      ...([["Nisaba", c.nisaba_text], ["Disk", c.disk_text]] as const).map(([side, text]) =>
                        h.section.class("min-w-0").children(
                          h.h3.class("text-note font-bold").children(side),
                          h.pre
                            .class("max-h-64 overflow-auto rounded-control bg-sunken p-2 font-source text-note whitespace-pre-wrap [overflow-wrap:anywhere]")
                            .attrs({ tabindex: "0", role: "region", "aria-label": `${c.path}, ${side}` })
                            .children(text ?? "Not there"),
                        ),
                      ),
                      c.nisaba_text != null &&
                        c.disk_text != null &&
                        h.div.class("max-h-72 overflow-auto rounded-control border border-line tablet:col-span-2").children(
                          diffView(h, { path: c.path, before: c.nisaba_text, after: c.disk_text }),
                        ),
                    ),
                ),
            ),
          ),
        changes.length > 0 && h.p.class("mt-3 text-ink-2").children("Nisaba saves a version first, so you can go back."),
      ],
      ...(changes.length && writer
        ? {
            footer: [
              button(h, { label: "Cancel", onPress: Message.Close() }),
              button(h, {
                label: "Apply changes",
                variant: "primary",
                onPress: Message.Apply(),
                busy: h.isRunning(Apply),
                blocked: open ? `Choose a side for ${plural(open, "file")} first.` : undefined,
              }),
            ],
          }
        : {}),
    })
  },
})
