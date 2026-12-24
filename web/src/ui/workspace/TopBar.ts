/** The bar over everything: where you are, whether it is saved, who is here, and how you work. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { Project } from "../../api/api.gen"
import type { StudioSession } from "../../workspace/session"
import { Routes } from "../Router"
import { avatar, button, iconButton, MenuButton, segmented, type MenuRow } from "../shared/controls"
import { initials, middle, plural } from "../shared/format"
import { icon } from "../shared/icons"
import type { CommandId } from "./commands"
import type { Preset, Size } from "./layout"
import type { Snapshot } from "./notes"
import { SaveState } from "./SaveState"

export interface TopBarOptions<M> {
  readonly studio: StudioSession
  readonly snap: Snapshot
  readonly project: Project
  readonly guest: boolean
  /** Whether the agent panel is open. */
  readonly agent: boolean
  readonly preset: Preset
  readonly size: Size
  /** The file in the editor, when the source is open. */
  readonly path: string | undefined
  readonly send: (id: CommandId) => M
  readonly onPerson: (peer: string) => M
  readonly onLate: (late: boolean) => M
}
/** One person may have several windows open; the bar shows each person once. */
export const peopleOf = (snap: Pick<Snapshot, "people">) => snap.people.filter((p, i, all) => all.findIndex((q) => q.user === p.user) === i)

export const projectMenu = (o: { role: Project["role"]; disk: boolean; guest: boolean; atDefault: boolean }): MenuRow[] => {
  const owner = o.role === "owner"
  const writer = owner || o.role === "editor"
  return [
    { value: "typeset", label: "Choose the manuscript to typeset" },
    ...(owner ? [{ value: "make-default", label: "Make project default", disabled: o.atDefault }] : []),
    { value: "history", label: "History", line: true },
    ...(o.guest ? [] : [{ value: "github", label: "GitHub sync" }, { value: "agent", label: "Agent" }]),
    ...(writer && o.disk ? [{ value: "disk", label: "Reconcile from disk" }] : []),
    { value: "appearance", label: "Appearance" },
    { value: "shortcuts", label: "All shortcuts", hint: "F1" },
    ...(owner ? [{ value: "rename-project", label: "Rename", line: true }] : []),
    ...(o.guest ? [] : [{ value: "leave", label: "Leave project", line: !owner }]),
    ...(owner ? [{ value: "delete-project", label: "Delete", danger: true, line: true }] : []),
  ]
}
export const topBar = <M>(h: Html.H<M>, o: TopBarOptions<M>): View.Content<M, any> => {
  const { snap, project, size, preset } = o
  const phone = size === "phone",
    // A phone shows one pane whatever the layout, and has no other way to these controls.
    focus = preset === "focus" && !phone,
    small = phone || size === "tablet"
  const people = peopleOf(snap)
  const role = snap.role
  const mode =
    role === "commenter" || role === "viewer"
      ? h.span
          .class("px-1 text-ink-2")
          .attr("title", role === "viewer" ? "You can read this paper" : "Your edits are suggestions")
          .children(role === "viewer" ? "Viewing" : "Suggesting")
      : small
        ? MenuButton(h, {
            key: "mode-menu",
            props: {
              label: snap.suggesting ? "Suggesting" : "Editing",
              name: `${snap.suggesting ? "Suggesting" : "Editing"}, how your typing counts`,
              items: [
                { value: "editing", label: "Editing", on: !snap.suggesting },
                { value: "suggesting", label: "Suggesting", on: snap.suggesting },
              ],
            },
            onEmit: { Picked: ({ value }) => ((value === "suggesting") !== snap.suggesting ? o.send("mode") : undefined) },
          })
        : segmented(h, {
            key: "mode",
            label: "How your typing counts",
            value: snap.suggesting ? "suggesting" : "editing",
            items: [
              { value: "editing", label: "Editing", title: "Your typing changes the text" },
              { value: "suggesting", label: "Suggesting", title: "Your typing becomes a suggestion" },
            ],
            onPick: () => o.send("mode"),
            tone: snap.suggesting ? "suggesting" : undefined,
          })
  return h.header
    .class("flex shrink-0 items-center gap-1.5 border-b border-line bg-surface px-2", focus ? "h-10" : "h-12")
    .children(
      !focus &&
        !o.guest &&
        h.a
          .class("inline-grid size-7 shrink-0 place-items-center rounded-control text-ink-2 hover:bg-sunken hover:text-ink pointer-coarse:size-11")
          .attrs({ href: Routes.Projects.href(), "aria-label": "Back to projects", title: "Back to projects" })
          .children(icon(h, "back")),
      h.h1.id("project-name").class("min-w-0 shrink truncate font-paper text-title font-semibold", focus && "sr-only").attrs({ tabindex: "-1", title: project.name }).children(project.name),
      !focus &&
        MenuButton(h, {
          key: "project-menu",
          props: {
            label: "Project menu",
            icon: "down",
            iconOnly: true,
            items: projectMenu({ role, guest: o.guest, disk: project.disk_status?.linked ?? false, atDefault: snap.entry === project.entrypoint }),
          },
          onEmit: { Picked: ({ value }) => o.send(value as CommandId) },
        }),
      o.path !== undefined &&
        (size === "wide" || focus) &&
        h.button
          .class("h-7 max-w-64 min-w-0 shrink truncate rounded-control px-2 font-source text-note text-ink-2 hover:bg-sunken hover:text-ink")
          .attrs({ type: "button", "aria-label": `${middle(o.path, 32)}, go to file ${o.path}`, title: `${o.path} (Ctrl+P)` })
          .on("click", o.send("goto-file"))
          .children(middle(o.path, 32)),
      SaveState(h, { key: "save", props: { studio: o.studio, snap, compact: small }, onEmit: { Late: ({ late }) => o.onLate(late) } }),
      h.span.class("flex-1"),
      !focus &&
        people.length > 0 &&
        h.div
          .class("flex items-center")
          .children(
            !small &&
              h.div.class("flex items-center gap-0.5").children(
                people.slice(0, 4).map((p) => {
                  const file = snap.files.find((f) => f.id === p.file)
                  const fileName = file?.path.split("/").at(-1)
                  const tip = fileName ? `Go to ${p.name}'s cursor (${fileName})` : p.name
                  return h.button
                    .key(p.user)
                    .class(
                      "inline-grid size-7 shrink-0 place-items-center rounded-full pointer-coarse:size-11",
                      file ? "cursor-pointer transition-transform hover:bg-sunken active:scale-95" : "cursor-default",
                    )
                    .attrs({
                      type: "button",
                      "aria-label": fileName ? `Go to ${p.name}'s cursor, ${fileName}` : `${p.name}, no file open`,
                      title: tip,
                    })
                    .disabled(!file)
                    .on("click", o.onPerson(p.peer))
                    .children(avatar(h, { name: p.name, letters: initials(p.name), color: p.color, label: tip }))
                }),
              ),
            MenuButton(h, {
              key: "people",
              props: {
                label: people.length > 4 ? `+${people.length - 4}` : `${people.length} here`,
                name: `${people.length > 4 ? `+${people.length - 4}` : `${people.length} here`}, ${plural(people.length, "other person", "other people")} in this project`,
                align: "end",
                items: people.map((p) => {
                  const file = snap.files.find((f) => f.id === p.file)
                  return { value: p.peer, label: file ? `Go to ${p.name}'s cursor` : p.name, disabled: !file, ...(file ? { hint: file.path.split("/").at(-1)! } : {}) }
                }),
              },
              onEmit: { Picked: ({ value }) => o.onPerson(value) },
            }),
          ),
      // The name of the project gives way first: how your typing counts has to be readable.
      !focus && h.div.class("flex shrink-0 items-center").children(mode),
      !phone &&
        segmented(h, {
          key: "preset",
          label: "Layout",
          value: preset,
          items: [
            { value: "write", label: "Write", title: "Files, source and paper (Alt+Shift+1)" },
            { value: "review", label: "Review", title: "Paper and notes (Alt+Shift+2)" },
            { value: "focus", label: "Focus", title: "Source and paper, nothing else (Alt+Shift+3)" },
          ],
          onPick: (value) => o.send(value),
        }),
      !focus &&
        (size === "wide"
          ? button(h, { label: "Export", id: "export", onPress: o.send("export"), shortcut: "Ctrl+Shift+D" })
          : !phone && iconButton(h, { label: "Export", icon: "download", id: "export", onPress: o.send("export"), shortcut: "Ctrl+Shift+D" })),
      !focus && !phone && !o.guest && iconButton(h, { label: "Agent", icon: "agent", id: "agent", expanded: o.agent, onPress: o.send("agent"), shortcut: "Alt+Shift+A" }),
      !focus && !o.guest && button(h, { label: "Share", id: "share", variant: "primary", onPress: o.send("share") }),
      !focus && iconButton(h, { icon: "command", label: "Command palette", shortcut: "Ctrl+K", id: "palette", onPress: o.send("palette") }),
    )
}
