import type { Html } from "effect/ui/html"
import { diffLines, foldSame } from "./diff"
import { plural } from "./format"

/** The difference between two texts. `+` and `-` stand in the gutter, so colour is never alone. */
export const diffView = <M>(h: Html.H<M>, o: { path: string; before: string; after: string }) => {
  const rows = foldSame(diffLines(o.before, o.after))
  if (!rows.some((r) => r.kind === "ins" || r.kind === "del")) return h.p.class("p-3 text-ink-2").children("No difference in this file.")
  return h.div
    .class("diff overflow-auto font-source text-source")
    .attrs({ tabindex: "0", role: "region", "aria-label": `Changes in ${o.path}` })
    .children(
      h.table.class("w-full border-collapse").children(
        h.tbody(
          rows.map((r) =>
            r.kind === "gap"
              ? h.tr(h.td.attr("colspan", "3").class("bg-sunken px-3 py-0.5 text-note text-ink-2 font-ui").children(plural(r.count, "unchanged line")))
              : h.tr.class(r.kind === "del" ? "bg-del-soft" : r.kind === "ins" ? "bg-ins-soft" : "").children(
                  h.td.class("w-10 pr-1 text-right text-ink-2 select-none align-top").children(String(r.after ?? r.before)),
                  h.td
                    .class("w-5 text-center font-bold select-none align-top", r.kind === "del" ? "text-del" : "text-ins")
                    .children(r.kind === "del" ? h.del.attr("aria-label", "removed").children("-") : r.kind === "ins" ? h.ins.attr("aria-label", "added").children("+") : ""),
                  h.td.class("whitespace-pre-wrap pr-3 [overflow-wrap:anywhere]").children(r.text || " "),
                ),
          ),
        ),
      ),
    )
}
