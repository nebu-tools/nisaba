/** What the typesetter complains about, as a list of ways to the place in the source. */
import type { Html } from "effect/ui/html"
import type { StudioSession } from "../../workspace/session"
import type { Location } from "../../workspace/locations"
import { iconButton } from "../shared/controls"
import { icon } from "../shared/icons"
import { plural } from "../shared/format"
import type { Snapshot } from "./notes"

type Problem = Snapshot["problems"][number]
export const lineOf = (text: string, offset: number) => {
  let line = 1
  for (let i = text.indexOf("\n"); i >= 0 && i < offset; i = text.indexOf("\n", i + 1)) line++
  return line
}
export const errorsOf = (snap: Pick<Snapshot, "problems">) => snap.problems.filter((p) => p.severity === "error").length
export function problemPlace(studio: StudioSession, snap: Snapshot, p: Problem): { range: Location; line: number; path: string } | undefined {
  const file = snap.files.find((f) => f.path === p.path)
  if (!file || p.start === undefined) return undefined
  const text = studio.read(file.id) ?? ""
  const from = Math.min(p.start, text.length)
  return { range: { fileId: file.id, fileRev: file.rev, from, to: Math.min(Math.max(from, p.end ?? from), text.length) }, line: lineOf(text, from), path: file.path }
}
export function problemSummary(snap: Pick<Snapshot, "problems">) {
  const errors = errorsOf(snap),
    warnings = snap.problems.length - errors
  return [errors && plural(errors, "error"), warnings && plural(warnings, "warning")].filter(Boolean).join(", ") || "No problems"
}
export const problemList = <M>(h: Html.H<M>, o: { studio: StudioSession; snap: Snapshot; onPick: (index: number) => M; onClose: M }) =>
  h.section
    .id("problems")
    .class("flex max-h-48 shrink-0 flex-col border-t border-line bg-surface")
    .attr("aria-label", "Problems")
    .children(
      h.div
        .class("flex items-center justify-between pr-2 pl-3")
        .children(h.h3.class("font-bold").children(problemSummary(o.snap)), iconButton(h, { icon: "close", label: "Close problems", onPress: o.onClose })),
      h.ul.class("overflow-y-auto pb-2").children(
        o.snap.problems.map((p, i) => {
          const at = problemPlace(o.studio, o.snap, p)
          return h.li.key(String(i)).children(
            h.button
              .class("flex w-full items-start gap-2 px-3 py-1 text-left hover:bg-sunken focus-visible:-outline-offset-2 disabled:text-ink-2 pointer-coarse:py-2.5")
              .attrs({ type: "button", "data-problem": String(i) })
              .disabled(!at)
              .on("click", o.onPick(i))
              .children(
                h.span.class(p.severity === "error" ? "text-bad" : "text-warn", "mt-0.5").children(icon(h, "warning")),
                h.span
                  .class("min-w-0 break-words")
                  .children(
                    h.span.class("font-bold").children(p.severity === "error" ? "Error, " : "Warning, "),
                    p.message,
                    at && h.span.class("text-ink-2").children(`, ${at.path}, line ${at.line}`),
                  ),
              ),
          )
        }),
      ),
    )
