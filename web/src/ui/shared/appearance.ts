/** Puts the reading preferences on the document. The stylesheet does the rest. */
import type { Prefs } from "../../workspace/prefs"
export function applyAppearance(prefs: Prefs) {
  const root = document.documentElement
  if (prefs.theme === "system") delete root.dataset.theme
  else root.dataset.theme = prefs.theme
  root.toggleAttribute("data-dim-pages", prefs.dimPagesInDark)
  root.style.setProperty("--text-view-size", prefs.textViewFontSize + "px")
}
