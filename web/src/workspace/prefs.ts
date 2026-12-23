export type ExportFormat = "pdf" | "pdf-a" | "annotated" | "reviewed" | "archive"
export interface Prefs {
  theme: "system" | "light" | "dark"
  dimPagesInDark: boolean
  editorFontSize: number
  editorLineHeight: number
  editorWrap: boolean
  editorLineNumbers: boolean
  editorTabSize: number
  textViewFontSize: number
  srMarkBoundaries: boolean
  previewMode: "pages" | "text"
  widths: Record<"write" | "review" | "focus", { files: number; source: number; notes: number }>
  lastExportFormat: ExportFormat
}
/** A change as a step from what holds now, so quick changes in a row add up instead of replacing each other. */
export type PrefsEdit = (now: Prefs) => Partial<Prefs>
export const editPrefs = (now: Prefs, edit: PrefsEdit): Prefs => ({ ...now, ...edit(now) })
export const defaults: Prefs = {
  theme: "system",
  dimPagesInDark: false,
  editorFontSize: 14,
  editorLineHeight: 1.5,
  editorWrap: true,
  editorLineNumbers: true,
  editorTabSize: 2,
  textViewFontSize: 18,
  srMarkBoundaries: false,
  previewMode: "pages",
  widths: {
    write: { files: 240, source: 540, notes: 320 },
    review: { files: 240, source: 480, notes: 320 },
    focus: { files: 240, source: 640, notes: 320 },
  },
  lastExportFormat: "pdf",
}
const key = "nisaba.prefs.v1"
export function loadPrefs(storage?: Pick<Storage, "getItem">): Prefs {
  const prefs = structuredClone(defaults)
  try {
    const raw = JSON.parse((storage ?? localStorage).getItem(key) ?? "{}")
    for (const k of ["editorWrap", "editorLineNumbers", "dimPagesInDark", "srMarkBoundaries"] as const)
      if (typeof raw[k] === "boolean") prefs[k] = raw[k]
    for (const k of ["editorFontSize", "editorLineHeight", "editorTabSize", "textViewFontSize"] as const) {
      const n = raw[k]
      if (
        k === "editorTabSize"
          ? [2, 4, 8].includes(n)
          : typeof n === "number" && (k === "editorLineHeight" ? n >= 1 && n <= 3 : n >= 10 && n <= 48)
      )
        prefs[k] = n
    }
    if (["light", "dark", "system"].includes(raw.theme)) prefs.theme = raw.theme
    if (raw.previewMode === "text") prefs.previewMode = "text"
    if (["pdf", "pdf-a", "annotated", "reviewed", "archive"].includes(raw.lastExportFormat)) prefs.lastExportFormat = raw.lastExportFormat
    for (const mode of ["write", "review", "focus"] as const)
      for (const pane of ["files", "source", "notes"] as const) {
        const n = raw.widths?.[mode]?.[pane]
        if (Number.isFinite(n) && n >= 0 && n <= 10000) prefs.widths[mode][pane] = n
      }
  } catch {
    /* Blocked storage or a damaged record leaves usable defaults. */
  }
  return prefs
}
export function savePrefs(prefs: Prefs, storage?: Pick<Storage, "setItem">) {
  try {
    ;(storage ?? localStorage).setItem(key, JSON.stringify(prefs))
    return true
  } catch {
    return false
  }
}
