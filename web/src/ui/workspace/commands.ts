/**
 * Every command of the workspace in one table: its name, its keys and where it
 * belongs. The palette, the shortcut sheet and the keyboard all read it.
 * A command travels as one document event, and the part that owns it answers.
 */
import { Effect, Schema } from "effect"
import { Command, Component } from "effect/ui"
import { HtmlSubscription } from "effect/ui/html"

export type Group = "Go to" | "View" | "Review" | "Write" | "Project"
interface Row {
  readonly id: string
  readonly label: string
  readonly group: Group
  /** `Mod` is Cmd on a Mac, Ctrl elsewhere. Alt+Shift rows match the physical key. */
  readonly keys?: string
  /** What it needs: editing rights, comment rights, an editor on screen, or ownership. */
  readonly needs?: "edit" | "comment" | "own" | "note"
  /** Left out of the palette, which it would only close. */
  readonly hidden?: true
}
const table = [
  { id: "palette", label: "Command palette", group: "Go to", keys: "Mod+K", hidden: true },
  { id: "goto-file", label: "Go to file", group: "Go to", keys: "Mod+P" },
  { id: "typeset", label: "Choose the manuscript to typeset", group: "Go to", keys: "Alt+Shift+T" },
  { id: "previous-manuscript", label: "Previous manuscript", group: "Go to", keys: "Alt+Shift+R" },
  { id: "next-region", label: "Next part of the window", group: "Go to", keys: "F6", hidden: true },
  { id: "previous-region", label: "Previous part of the window", group: "Go to", keys: "Shift+F6", hidden: true },
  { id: "next-problem", label: "Next problem", group: "Go to", keys: "F8" },
  { id: "previous-problem", label: "Previous problem", group: "Go to", keys: "Shift+F8" },
  { id: "jump", label: "Jump between source and paper", group: "Go to", keys: "Alt+Shift+J" },
  { id: "where", label: "Where am I", group: "Go to", keys: "Alt+Shift+I" },
  { id: "write", label: "Write layout", group: "View", keys: "Alt+Shift+1" },
  { id: "review", label: "Review layout", group: "View", keys: "Alt+Shift+2" },
  { id: "focus", label: "Focus layout", group: "View", keys: "Alt+Shift+3" },
  { id: "source", label: "Show or hide the source", group: "View", keys: "Alt+Shift+E" },
  { id: "files", label: "Show or hide the files", group: "View", keys: "Mod+B" },
  { id: "notes", label: "Show or hide the notes", group: "View" },
  { id: "agent", label: "Show or hide the agent", group: "View", keys: "Alt+Shift+A" },
  { id: "text-view", label: "Switch between Pages and Text", group: "View", keys: "Alt+Shift+V" },
  { id: "appearance", label: "Appearance, theme and text size", group: "View" },
  { id: "theme-light", label: "Light theme", group: "View" },
  { id: "theme-dark", label: "Dark theme", group: "View" },
  { id: "theme-system", label: "System theme", group: "View" },
  { id: "dim-pages", label: "Dim pages in dark mode", group: "View" },
  { id: "reset-layout", label: "Reset layout", group: "View" },
  { id: "comment", label: "Comment on the selection", group: "Review", keys: "Alt+Shift+C", needs: "comment" },
  { id: "next-note", label: "Next note", group: "Review", keys: "Alt+Shift+N" },
  { id: "previous-note", label: "Previous note", group: "Review", keys: "Alt+Shift+B" },
  { id: "undo-decision", label: "Undo the last decision", group: "Review", keys: "Alt+Shift+Z", needs: "edit" },
  { id: "mode", label: "Switch between Editing and Suggesting", group: "Write", keys: "Alt+Shift+S", needs: "edit" },
  { id: "format", label: "Format the file", group: "Write", keys: "Alt+Shift+F", needs: "edit" },
  { id: "find", label: "Find in the file", group: "Write" },
  { id: "goto-line", label: "Go to line", group: "Write" },
  { id: "save-state", label: "Check save status", group: "Project", keys: "Mod+S" },
  { id: "export", label: "Export", group: "Project", keys: "Mod+Shift+D" },
  { id: "share", label: "Share", group: "Project" },
  { id: "history", label: "History", group: "Project" },
  { id: "github", label: "GitHub sync", group: "Project" },
  { id: "disk", label: "Reconcile from disk", group: "Project", needs: "edit" },
  { id: "make-default", label: "Make this the project default", group: "Project", needs: "own" },
  { id: "rename-project", label: "Rename project", group: "Project", needs: "own" },
  { id: "delete-project", label: "Delete project", group: "Project", needs: "own" },
  { id: "leave", label: "Leave project", group: "Project" },
  { id: "shortcuts", label: "All shortcuts", group: "Project", keys: "F1" },
] as const satisfies readonly Row[]
export type CommandId = (typeof table)[number]["id"]
export const commands: readonly (Row & { readonly id: CommandId })[] = table

export interface CommandAccess {
  editable: boolean
  commentable: boolean
  owner: boolean
}
export const availableCommands = (access: CommandAccess) =>
  commands.filter(({ needs }) => needs === "edit" ? access.editable : needs === "comment" ? access.commentable : needs === "own" ? access.owner : true)

/** Keys that work while a note has the focus, outside a text field. */
export const noteKeys = ({ editable, commentable }: CommandAccess): readonly (readonly [string, string])[] => [
  ["J", "Next note"],
  ["K", "Previous note"],
  ["Enter", "Go to the passage"],
  ...(commentable ? [["R", "Reply"], ["E", "Resolve or reopen"]] as const : []),
  ...(editable ? [["A", "Accept"]] as const : []),
  ...(commentable ? [["X", editable ? "Reject or withdraw" : "Withdraw"]] as const : []),
  ["S", "Show source"],
]
export const paperKeys = [
  ["+", "Larger"],
  ["-", "Smaller"],
  ["0", "Fit width"],
  ["G", "Go to page"],
] as const

interface Key {
  readonly key: string
  readonly code: string
  readonly shift: boolean
  readonly ctrl: boolean
  readonly alt: boolean
  readonly meta: boolean
}
const isMac = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform)
const also: readonly (readonly [string, CommandId])[] = [
  ["Alt+ArrowDown", "next-note"],
  ["Alt+ArrowUp", "previous-note"],
]
const combinations = [...commands.flatMap((c) => (c.keys ? [[c.keys, c.id] as const] : [])), ...also]
/** The command of a key press. Ctrl+Alt never matches: it is AltGr on many keyboards. */
export function commandOf(k: Key, mac = isMac()): CommandId | undefined {
  if (k.ctrl && k.alt) return undefined
  for (const [keys, id] of combinations) {
    const parts = keys.split("+")
    const last = parts.pop()!
    const mod = parts.includes("Mod")
    if (k.alt !== parts.includes("Alt") || k.shift !== parts.includes("Shift")) continue
    if (mod ? (mac ? !k.meta || k.ctrl : !k.ctrl || k.meta) : k.ctrl || k.meta) continue
    const hit = /^[A-Z]$/.test(last) ? k.code === "Key" + last : /^\d$/.test(last) ? k.code === "Digit" + last : k.key === last
    // Mod combinations follow the letter on the key cap, as everywhere else on the system.
    if (mod && /^[A-Z]$/.test(last) ? k.key.toUpperCase() === last : hit) return id
  }
  return undefined
}
export const keyLabel = (keys: string, mac = isMac()) =>
  mac ? keys.replace("Mod", "Cmd").replace("Alt", "Option") : keys.replace("Mod", "Ctrl")

const EVENT = "nisaba:command"
const Issue = Command.make("IssueCommand", { args: { id: Schema.String } }, ({ id }) =>
  Effect.sync(() => {
    document.dispatchEvent(new CustomEvent(EVENT, { detail: id }))
    return Component.noop
  }),
)
export const issue = (id: CommandId) => Issue.make({ id })
/** Answers the commands a component owns. */
export const onCommand = <O extends { readonly [K in CommandId]?: unknown }>(own: O) => {
  type M = NonNullable<O[keyof O]>
  return HtmlSubscription.onCustomEvent(EVENT, ({ detail }): M | undefined => own[detail as CommandId & keyof O] as M | undefined)
}
