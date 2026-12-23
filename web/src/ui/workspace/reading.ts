/** Turns the typesetter's reading blocks into text with marks, and picks passages to comment on. */
import type { ReadingBlock, SourceRange } from "../../compiler/protocol"
import type { Location } from "../../workspace/locations"

export interface TextMark {
  readonly id: string
  readonly kind: "comment" | "ins" | "del"
  readonly fileId: string
  readonly from: number
  readonly to: number
}
export interface Piece {
  readonly text: string
  readonly marks: readonly TextMark[]
  readonly target: string | undefined
}
type Segment = ReadingBlock["segments"][number]
const ranged = (s: Segment): s is Segment & SourceRange => s.path !== undefined && s.start !== undefined && s.end !== undefined && s.end > s.start

/** Cuts a block's text where marks begin and end. A segment whose text is not its source is marked whole. */
export function pieces(block: ReadingBlock, marks: readonly TextMark[], locate: (r: SourceRange) => Location | undefined): Piece[] {
  return block.segments.flatMap((s): Piece[] => {
    const at = ranged(s) ? locate({ path: s.path, start: s.start, end: s.end }) : undefined
    const mine = at ? marks.filter((m) => m.fileId === at.fileId && m.from < at.to && m.to > at.from) : []
    if (!at || !mine.length) return [{ text: s.text, marks: [], target: s.target }]
    if (at.to - at.from !== s.text.length) return [{ text: s.text, marks: mine, target: s.target }]
    const cuts = [...new Set([at.from, at.to, ...mine.flatMap((m) => [Math.max(m.from, at.from), Math.min(m.to, at.to)])])].sort((a, b) => a - b)
    return cuts.slice(1).map((end, i) => {
      const start = cuts[i]!
      return { text: s.text.slice(start - at.from, end - at.from), marks: mine.filter((m) => m.from < end && m.to > start), target: s.target }
    })
  })
}

export interface Passage {
  readonly label: string
  readonly text: string
  readonly range: SourceRange
}
/** One stretch of source under some text, or nothing when it is generated or comes from several files. */
function cover(parts: readonly (Segment & SourceRange)[]): SourceRange | undefined {
  const path = parts[0]?.path
  if (path === undefined || parts.some((p) => p.path !== path)) return undefined
  return { path, start: Math.min(...parts.map((p) => p.start)), end: Math.max(...parts.map((p) => p.end)) }
}
export const blockName = (b: ReadingBlock) =>
  ({ heading: "heading", item: "list item", quote: "quotation", equation: "equation", caption: "caption", footnote: "footnote", raw: "code" })[b.kind as string] ??
  "paragraph"
export const blockText = (b: ReadingBlock) =>
  b.segments
    .map((s) => s.text)
    .join("")
    .replace(/\s+/g, " ")
    .trim()

/** The source of a whole block, when it has one. */
export const blockRange = (b: ReadingBlock) => cover(b.segments.filter(ranged))

/** What a comment can stand on: the whole block first, then each sentence of it. */
export function passages(block: ReadingBlock, language = "en"): Passage[] {
  const whole = blockRange(block)
  if (!whole) return []
  const text = block.segments.map((s) => s.text).join("")
  const out: Passage[] = [{ label: `Whole ${blockName(block)}`, text: blockText(block), range: whole }]
  const sentences = [...new Intl.Segmenter(language, { granularity: "sentence" }).segment(text)]
  if (sentences.length < 2) return out
  for (const { segment, index } of sentences) {
    const trimmed = segment.trim()
    if (!trimmed) continue
    const from = index + segment.indexOf(trimmed[0]!),
      to = index + segment.trimEnd().length
    let pos = 0
    const parts: (Segment & SourceRange)[] = []
    for (const s of block.segments) {
      const a = Math.max(from, pos) - pos,
        b = Math.min(to, pos + s.text.length) - pos
      pos += s.text.length
      if (a >= b || !ranged(s)) continue
      // Only verbatim text can be cut; anything else, such as a citation, is taken whole.
      const verbatim = s.end - s.start === s.text.length
      parts.push(verbatim ? { ...s, start: s.start + a, end: s.start + b } : s)
    }
    const range = cover(parts)
    if (range) out.push({ label: trimmed.length > 60 ? trimmed.slice(0, 57) + "…" : trimmed, text: trimmed, range })
  }
  return out
}

export type Section =
  | { readonly type: "list"; readonly id: string; readonly items: readonly ReadingBlock[] }
  | { readonly type: "block"; readonly id: string; readonly block: ReadingBlock }
  | { readonly type: "page"; readonly id: string; readonly page: number }
/** Joins neighbouring list items, and notes where a page begins. */
export function sections(blocks: readonly ReadingBlock[]): Section[] {
  const out: Section[] = []
  let page = -1
  for (const block of blocks) {
    if (block.page !== page) {
      page = block.page
      out.push({ type: "page", id: `page-${page}`, page })
    }
    const last = out.at(-1)
    if (block.kind === "item" && last?.type === "list") out[out.length - 1] = { ...last, items: [...last.items, block] }
    else if (block.kind === "item") out.push({ type: "list", id: "list-" + block.id, items: [block] })
    else out.push({ type: "block", id: block.id, block })
  }
  return out
}
