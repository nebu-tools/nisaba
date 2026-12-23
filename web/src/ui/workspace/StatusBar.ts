/** The line under everything: problems, the cursor, the pages and what you may do. */
import type { Html } from "effect/ui/html"
import { plural, roleName } from "../shared/format"
import { icon } from "../shared/icons"
import type { Snapshot } from "./notes"
import { errorsOf, problemSummary } from "./Problems"

export const statusBar = <M>(
  h: Html.H<M>,
  o: { snap: Snapshot; pages: number; cursor: { line: number; column: number } | null; open: boolean; onProblems: M },
) => {
  const errors = errorsOf(o.snap)
  return h.footer
    .class("flex h-6.5 shrink-0 items-center gap-4 border-t border-line bg-surface px-2 text-note text-ink-2 pointer-coarse:h-11")
    .attrs({ tabindex: "-1", id: "status" })
    .children(
      h.button
        .id("problems-button")
        .class("inline-flex h-full items-center gap-1.5 px-1 hover:text-ink focus-visible:-outline-offset-2 disabled:text-ink-2", errors > 0 && "font-bold text-bad")
        .attrs({ type: "button", "aria-expanded": o.snap.problems.length ? (o.open ? "true" : "false") : undefined })
        .disabled(!o.snap.problems.length)
        .on("click", o.onProblems)
        .children(icon(h, errors ? "warning" : "check"), problemSummary(o.snap)),
      h.span.class("flex-1"),
      o.cursor && h.span.class("tabular-nums").children(`Line ${o.cursor.line}, column ${o.cursor.column}`),
      o.pages > 0 && h.span.class("max-tablet:hidden").children(plural(o.pages, "page")),
      h.span.children(roleName[o.snap.role]),
    )
}
