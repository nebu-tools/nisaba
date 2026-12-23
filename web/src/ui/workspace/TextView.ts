/** The paper as ordinary text: headings, lists, tables and marks, for reading and commenting without the pages. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { ReadingBlock, SourceRange } from "../../compiler/protocol"
import type { Location } from "../../workspace/locations"
import { firstWords } from "../shared/format"
import { button } from "../shared/controls"
import { nameOf, type Names } from "./ReviewRail"
import { blockName, blockRange, blockText, pieces, sections, type Piece, type TextMark } from "./reading"

export interface TextViewOptions<M> {
  readonly blocks: readonly ReadingBlock[]
  readonly marks: readonly TextMark[]
  readonly authors: ReadonlyMap<string, string>
  readonly names: Names
  readonly active: string | undefined
  readonly boundaries: boolean
  readonly commentable: boolean
  readonly editable: boolean
  /** Notes that are on screen now, so `aria-details` never points at nothing. */
  readonly shownNotes: ReadonlySet<string>
  readonly locate: (r: SourceRange) => Location | undefined
  readonly sourceOf: (r: SourceRange) => string | undefined
  readonly onNote: (id: string) => M
  readonly onComment: (block: ReadingBlock) => M
  readonly composing: string | undefined
  readonly composer: () => View.Content<M, any>
}
const words = { comment: ["comment by", "end comment"], ins: ["inserted by", "end insertion"], del: ["deleted by", "end deletion"] } as const

export const textView = <M>(h: Html.H<M>, o: TextViewOptions<M>): View.Content<M, any> => {
  const known = new Set(o.blocks.map((b) => b.id))
  const run = (piece: Piece, first: (id: string) => boolean, last: (id: string) => boolean): View.Content<M, any> | string => {
    let node: View.Content<M, any> | string = piece.text
    if (piece.target && known.has(piece.target))
      node = h.a.class("text-accent underline underline-offset-2").attr("href", `#block-${piece.target}`).children(piece.text)
    for (const m of piece.marks) {
      const element = m.kind === "comment" ? h.mark : m.kind === "ins" ? h.ins : h.del
      const author = nameOf(o.names, o.authors.get(m.id) ?? "")
      node = element
        .class(o.active === m.id && "is-active")
        .attrs({ "data-mark": m.id, "data-kind": m.kind, "aria-details": o.shownNotes.has(m.id) ? `note-${m.id}` : undefined })
        .on("click", o.onNote(m.id))
        .children(
          o.boundaries && first(m.id) && h.span.class("boundary sr-only").children(` ${words[m.kind][0]} ${author}: `),
          node,
          o.boundaries && last(m.id) && h.span.class("boundary sr-only").children(` ${words[m.kind][1]} `),
        )
    }
    return node
  }
  const content = (block: ReadingBlock, cut = pieces(block, o.marks, o.locate)) => {
    const at = (id: string) => cut.flatMap((p, i) => (p.marks.some((m) => m.id === id) ? [i] : []))
    return cut.map((p, i) => run(p, (id) => at(id)[0] === i, (id) => at(id).at(-1) === i))
  }
  const table = (rows: NonNullable<ReadingBlock["rows"]>): View.Content<M, any> =>
    h.table.children(
      h.tbody(
        rows.map((row) => h.tr(row.map((cell) => (cell.header ? h.th.attr("scope", "col") : h.td).children(cell.blocks.flatMap((b) => (b.rows ? [table(b.rows)] : content(b))))))),
      ),
    )
  const element = (block: ReadingBlock, cut: Piece[]): View.Content<M, any> => {
    const id = `block-${block.id}`
    switch (block.kind) {
      case "heading": {
        const level = Math.min(6, (block.level ?? 1) + 1)
        const tag = { 2: h.h2, 3: h.h3, 4: h.h4, 5: h.h5, 6: h.h6 }[level as 2 | 3 | 4 | 5 | 6]
        return tag
          .id(id)
          .attrs({ tabindex: "-1", "aria-level": (block.level ?? 1) > 5 ? String((block.level ?? 1) + 1) : undefined })
          .children(content(block, cut))
      }
      case "quote":
        return h.blockquote.id(id).attr("tabindex", "-1").children(content(block, cut))
      case "raw":
        return h.pre.id(id).class("overflow-x-auto rounded-control bg-sunken p-2 font-source text-source").attr("tabindex", "0").children(h.code(content(block, cut)))
      case "equation": {
        const seg = block.segments.find((s) => s.path !== undefined && s.start !== undefined && s.end !== undefined)
        const source = seg && o.sourceOf({ path: seg.path!, start: seg.start!, end: seg.end! })
        return h.div
          .id(id)
          .class("overflow-x-auto py-1 font-source text-source")
          .attrs({ role: "group", "aria-label": `Equation${block.alt ? `: ${block.alt}` : ""}`, tabindex: "0" })
          .children(block.alt ?? source ?? blockText(block))
      }
      case "figure":
        return h.figure
          .id(id)
          .attr("tabindex", "-1")
          .class("rounded-control bg-sunken p-3")
          .children(
            block.alt ? h.p(block.alt) : blockText(block) ? h.p(content(block, cut)) : h.p.class("text-ink-2").children("This figure has no description." + (o.editable ? " Add one with alt in the source." : "")),
          )
      case "caption":
        return h.p.id(id).attr("tabindex", "-1").class("text-[0.9em] text-ink-2").children(content(block, cut))
      case "table":
        return h.div.id(id).class("overflow-x-auto").attrs({ tabindex: "0", role: "group", "aria-label": "Table" }).children(block.rows ? table(block.rows) : h.p(content(block, cut)))
      case "footnote":
        return h.p.id(id).attrs({ role: "note", tabindex: "-1" }).class("text-[0.9em]").children(content(block, cut))
      default:
        return h.p.id(id).attr("tabindex", "-1").children(content(block, cut))
    }
  }
  const row = (block: ReadingBlock) => {
    const cut = pieces(block, o.marks, o.locate)
    const may = o.commentable && blockRange(block) !== undefined
    return h.div
      .key(block.id)
      .class("block-row group/row relative -m-1 flex items-start gap-2 p-1")
      .attr("data-block", block.id)
      .children(
        h.div.class("min-w-0 flex-1").children(
          element(block, cut),
          [...new Set(cut.flatMap((p) => p.marks.map((m) => m.id)))].map((id) =>
            h.button
              .key("to-" + id)
              .class("mr-2 rounded-control font-ui text-note text-accent underline underline-offset-2 not-focus-visible:sr-only")
              .attr("type", "button")
              .on("click", o.onNote(id))
              .children(`Note by ${nameOf(o.names, o.authors.get(id) ?? "")}`),
          ),
          o.composing === block.id && h.div.class("my-2 font-ui text-ui").children(o.composer()),
        ),
        may &&
          h.div.class("block-comment w-21 shrink-0 font-ui text-ui").children(
            button(h, {
              label: "Comment",
              small: true,
              variant: "quiet",
              id: `comment-${block.id}`,
              name: `Comment on ${blockName(block)}: ${firstWords(blockText(block))}`,
              onPress: o.onComment(block),
            }),
          ),
      )
  }
  if (!o.blocks.length) return h.p.class("late p-6 text-ink-2").children("Reading the paper…")
  return h.div
    .class("text-view mx-auto flex w-full max-w-[46rem] flex-col gap-3 px-6 py-6 max-tablet:px-4")
    .attrs({ role: "document", "aria-label": "The paper as text" })
    .children(
      sections(o.blocks).map((s) =>
        s.type === "page"
          ? h.p.key(s.id).class("border-t border-line pt-1 font-ui text-note text-ink-2 first:border-0").children(`Page ${s.page + 1}`)
          : s.type === "list"
            ? h.ul.key(s.id).attr("role", "list").class("flex flex-col gap-1").children(
                s.items.map((b) => h.li.key(b.id).style({ marginInlineStart: `${((b.level ?? 1) - 1) * 1.25}em` }).children(row(b))),
              )
            : row(s.block),
      ),
    )
}
