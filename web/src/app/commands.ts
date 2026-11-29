/**
 * Commands and their keys. Every action of the workspace is a command, so
 * the palette lists it, the shortcut sheet documents it, and a key runs it.
 *
 * A key is written like "Mod+Shift+F". Mod is Cmd on a Mac and Ctrl
 * elsewhere.
 */

export interface Command {
  id: string
  title: string
  /** The heading it is listed under in the shortcut sheet. */
  group: "Go to" | "View" | "Edit" | "Project" | "Help"
  keys?: string
  run: () => void
  /** False hides the command, as for an action the person's role does not allow. */
  available?: () => boolean
}

export const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform)

/** Whether a key event is the key `keys` names. */
export function matches(event: KeyboardEvent, keys: string, mac = isMac): boolean {
  const parts = keys.split("+")
  const key = parts[parts.length - 1]!
  const want = (name: string): boolean => parts.includes(name)
  const mod = mac ? event.metaKey : event.ctrlKey
  const other = mac ? event.ctrlKey : event.metaKey
  if (mod !== want("Mod") || other || event.shiftKey !== want("Shift") || event.altKey !== want("Alt")) return false
  if (key.length === 1) {
    // With Alt held, `key` is a different character on some layouts; `code` names the physical key.
    return event.key.toLowerCase() === key.toLowerCase() || event.code === `Key${key.toUpperCase()}` || event.code === `Digit${key}`
  }
  return event.key === key
}

/** A key as people read it: "Ctrl+Shift+F", or "⇧⌘F" on a Mac. */
export function keyLabel(keys: string, mac = isMac): string {
  const parts = keys.split("+")
  if (!mac) return parts.map((p) => (p === "Mod" ? "Ctrl" : p)).join("+")
  const symbols: Record<string, string> = { Mod: "⌘", Shift: "⇧", Alt: "⌥" }
  const key = parts[parts.length - 1]!
  const order = ["Alt", "Shift", "Mod"].filter((m) => parts.includes(m)).map((m) => symbols[m])
  return order.join("") + key
}

/** Keys of the editor itself. They are listed in the shortcut sheet; CodeMirror runs them. */
export const EDITOR_KEYS: { title: string; keys: string }[] = [
  { title: "Find and replace in the file", keys: "Mod+F" },
  { title: "Find next, find previous", keys: "Mod+G, Shift+Mod+G" },
  { title: "Add the next occurrence to the selection", keys: "Mod+D" },
  { title: "Select every occurrence", keys: "Mod+Shift+L" },
  { title: "Go to a line", keys: "Alt+G" },
  { title: "Undo, redo", keys: "Mod+Z, Mod+Shift+Z" },
  { title: "Comment or uncomment the line", keys: "Mod+/" },
  { title: "Move the line up or down", keys: "Alt+↑, Alt+↓" },
  { title: "Add a cursor above or below", keys: "Mod+Alt+↑, Mod+Alt+↓" },
  { title: "Indent, outdent", keys: "Tab, Shift+Tab" },
  { title: "Leave the editor with the keyboard", keys: "Esc, then Tab" },
]
