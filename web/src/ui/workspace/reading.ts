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
  /** The parts whose text is their source, letter by letter. They find the passage again after an edit before it. */
  readonly verbatim: readonly Verbatim[]
}
interface Verbatim {
  readonly start: number
  readonly text: string
}
type Part = Segment & SourceRange
const isVerbatim = (s: Part) => s.end - s.start === s.text.length
const verbatimOf = (parts: readonly Part[]) => parts.filter(isVerbatim).map(({ start, text }): Verbatim => ({ start, text }))
/** One stretch of source under some text, or nothing when it is generated or comes from several files. */
function cover(parts: readonly Part[]): SourceRange | undefined {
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
  const out: Passage[] = [{ label: `Whole ${blockName(block)}`, text: blockText(block), range: whole, verbatim: verbatimOf(block.segments.filter(ranged)) }]
  const sentences = [...new Intl.Segmenter(language, { granularity: "sentence" }).segment(text)]
  if (sentences.length < 2) return out
  for (const { segment, index } of sentences) {
    const trimmed = segment.trim()
    if (!trimmed) continue
    const from = index + segment.indexOf(trimmed[0]!),
      to = index + segment.trimEnd().length
    let pos = 0
    const parts: Part[] = []
    for (const s of block.segments) {
      const a = Math.max(from, pos) - pos,
        b = Math.min(to, pos + s.text.length) - pos
      pos += s.text.length
      if (a >= b || !ranged(s)) continue
      // Only verbatim text can be cut; anything else, such as a citation, is taken whole.
      parts.push(isVerbatim(s) ? { ...s, text: s.text.slice(a, b), start: s.start + a, end: s.start + b } : s)
    }
    const range = cover(parts)
    if (range) out.push({ label: trimmed.length > 60 ? trimmed.slice(0, 57) + "…" : trimmed, text: trimmed, range, verbatim: verbatimOf(parts) })
  }
  return out
}

/** How far an edit elsewhere may have moved a passage since the paper was last typeset. */
const REACH = 2048
/** Enough of a passage's end to know it by, when its middle was edited. */
const PROBE = 24
/** Spaces and quotes as typeset and as written count as the same. The length stays, so positions do too. */
const plain = (s: string) => s.replace(/[\s~]/g, " ").replace(/[‘’‚‛]/g, "'").replace(/[“”„‟]/g, '"')

/**
 * Where a passage stands in `source` now. Its range is as old as the last typesetting, so an edit before it moves the
 * words away from under the range. The nearest place where all verbatim parts still stand together wins; when the
 * passage itself was edited, its two ends are looked for one by one. What cannot be found keeps its range.
 */
export function settle(source: string, { range, verbatim }: Pick<Passage, "range" | "verbatim">): SourceRange {
  const parts = verbatim.map((p) => ({ start: p.start, text: plain(p.text) }))
  const [first] = parts,
    last = parts.at(-1)
  if (!first || !last) return range
  const base = Math.max(0, range.start - REACH)
  const near = plain(source.slice(base, range.end + REACH))
  const stands = (text: string, at: number) => at >= base && near.startsWith(text, at - base)
  /** How far `text` moved from `start`: the least distance that `fits`. */
  const moved = (text: string, start: number, fits: (by: number) => boolean = () => true) => {
    let best: number | undefined
    for (let i = near.indexOf(text); i >= 0; i = near.indexOf(text, i + 1)) {
      const by = base + i - start
      if ((best === undefined || Math.abs(by) < Math.abs(best)) && fits(by)) best = by
    }
    return best
  }
  const shift = (from: number, to: number): SourceRange => ({ ...range, start: range.start + from, end: range.end + to })

  const longest = parts.reduce((a, b) => (b.text.length > a.text.length ? b : a))
  const together = moved(longest.text, longest.start, (by) => parts.every((p) => stands(p.text, p.start + by)))
  if (together !== undefined) return shift(together, together)

  const head = first.text.slice(0, PROBE),
    tail = last.text.slice(-PROBE)
  const known = (probe: string) => probe.trim().length > 3
  const from = known(head) ? moved(head, first.start) : undefined
  const tailStart = last.start + last.text.length - tail.length
  const to = known(tail) ? moved(tail, tailStart, (by) => from === undefined || range.end + by > range.start + from) : undefined
  return shift(from ?? to ?? 0, to ?? from ?? 0)
}

/** A range without the spaces and tabs at its ends. One of nothing else keeps them. */
export function trimmed<R extends { readonly from: number; readonly to: number }>(source: string, range: R): R {
  let { from, to } = range
  const blank = (at: number) => source[at] === " " || source[at] === "\t"
  while (from < to && blank(from)) from++
  while (from < to && blank(to - 1)) to--
  return from < to ? { ...range, from, to } : range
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
