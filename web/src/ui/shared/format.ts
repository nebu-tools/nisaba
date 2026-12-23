/** Words and dates as the interface writes them (sentence case, no separators but commas). */
import type { CheckpointKind, Role, ShareRole } from "../../api/api.gen"

export const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`

export const roleName: Record<Role, string> = { owner: "Owner", editor: "Editor", commenter: "Commenter", viewer: "Viewer" }
export const shareRoleName: Record<ShareRole, string> = { editor: "Can edit", commenter: "Can comment", viewer: "Can view" }
export const roleSentence: Record<Role, string> = {
  viewer: "You can read it.",
  commenter: "You can read it, comment, and suggest edits.",
  editor: "You can read, comment, and edit.",
  owner: "You can read, comment, and edit.",
}
export const checkpointKind: Record<CheckpointKind, string> = {
  manual: "Named",
  auto: "Automatic",
  restore: "Before a restore",
  import: "Before an import",
}

const dayOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
/** "14:20" today, "Yesterday", "12 May", "12 May 2025". `ms` is milliseconds. */
export function shortDate(ms: number, now = Date.now(), locale?: string) {
  const d = new Date(ms),
    n = new Date(now)
  const days = Math.round((dayOf(n) - dayOf(d)) / 86400000)
  if (days <= 0) return d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })
  if (days === 1) return "Yesterday"
  return d.toLocaleDateString(locale, {
    day: "numeric",
    month: "short",
    ...(d.getFullYear() === n.getFullYear() ? {} : { year: "numeric" }),
  })
}
/** The heading a version sits under: "Today", "Yesterday", or the date. */
export function dayHeading(ms: number, now = Date.now(), locale?: string) {
  return dayOf(new Date(ms)) === dayOf(new Date(now)) ? "Today" : shortDate(ms, now, locale)
}
export const clock = (ms: number, locale?: string) => new Date(ms).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })
export const fullDate = (ms: number, locale?: string) => new Date(ms).toLocaleString(locale, { dateStyle: "full", timeStyle: "short" })

export function initials(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean)
  const letters = words.length > 1 ? [words[0]!, words.at(-1)!].map((w) => [...w][0]!) : [...(words[0] ?? "?")].slice(0, 2)
  return letters.join("").toUpperCase()
}
export function bytes(n: number) {
  if (n < 1024) return plural(n, "byte")
  const kb = n / 1024
  return kb < 1024 ? `${Math.round(kb)} KB` : `${(kb / 1024).toFixed(kb < 10240 ? 1 : 0)} MB`
}
/** Keeps the start and the file name of a long path. */
export function middle(path: string, max = 42) {
  if (path.length <= max) return path
  const tail = path.slice(path.lastIndexOf("/"))
  const room = Math.max(4, max - tail.length - 1)
  return tail.length >= max - 4 ? "…" + path.slice(-(max - 1)) : path.slice(0, room) + "…" + tail
}
export const needsReview = (comments: number, edits: number) =>
  [comments && plural(comments, "comment"), edits && plural(edits, "edit")].filter(Boolean).join(", ") || "None"
/** The first words of a passage, for the name of a button. */
export function firstWords(text: string, count = 6) {
  const words = text.replace(/\s+/g, " ").trim().split(" ")
  return words.slice(0, count).join(" ") + (words.length > count ? "…" : "")
}
/** Typst source as a reader would see it, without its math markup. For showing a quote, never for storing or comparing one. */
export const cleanQuote = (text: string) =>
  text
    .replace(/\bop\(\s*"([^"]*)"[^()]*\)/g, "$1")
    .replace(/\\([%_$])|\$/g, (_, escaped?: string) => escaped ?? "")
    .replace(/<=/g, "≤")
    .replace(/>=/g, "≥")
    .replace(/!=/g, "≠")
/** Names an inserted or deleted text, also when it is only whitespace. */
export function visibleText(text: string) {
  if (/^\s+$/.test(text)) return text.includes("\n") ? "line break" : "space"
  return text
}
