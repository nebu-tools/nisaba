/** Puts the reading preferences on the document. The stylesheet does the rest. */
import type { Prefs, PrefsEdit } from "../../workspace/prefs"
import type { StudioSession } from "../../workspace/session"

export function applyAppearance(prefs: Prefs) {
  const root = document.documentElement
  if (prefs.theme === "system") delete root.dataset.theme
  else root.dataset.theme = prefs.theme
  root.toggleAttribute("data-dim-pages", prefs.dimPagesInDark)
  root.style.setProperty("--text-view-size", prefs.textViewFontSize + "px")
}
/** Changes how Nisaba looks from inside a project: kept, and on the screen at once. */
export function restyle(studio: Pick<StudioSession, "configure">, edit: PrefsEdit) {
  const now = studio.configure(edit)
  applyAppearance(now)
  return now
}
/** The looks that have a command of their own, and what is said once they hold. */
export const looks = {
  "theme-light": { edit: () => ({ theme: "light" }), words: () => "Light theme." },
  "theme-dark": { edit: () => ({ theme: "dark" }), words: () => "Dark theme." },
  "theme-system": { edit: () => ({ theme: "system" }), words: () => "The theme follows your system." },
  "dim-pages": {
    edit: (now) => ({ dimPagesInDark: !now.dimPagesInDark }),
    words: (now) => (now.dimPagesInDark ? "Pages are dimmed in dark mode." : "Pages stay white in dark mode."),
  },
} as const satisfies Record<string, { edit: PrefsEdit; words: (now: Prefs) => string }>
export type Look = keyof typeof looks
