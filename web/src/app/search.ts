/**
 * Search across the project, and the outline. Both run in the client over
 * the text it already holds (DESIGN.md section 9).
 */
import type { LoroDoc, LoroText } from "loro-crdt"

export interface SearchOptions {
  caseSensitive: boolean
  wholeWord: boolean
  regex: boolean
}

export interface Match {
  /** UTF-16 offsets in the file's text. */
  from: number
  to: number
  /** The line from 1. */
  line: number
  /** The text of the line, cut to a readable length around the match, and where the match lies in it. */
  preview: string
  previewFrom: number
  previewTo: number
}

export interface FileMatches {
  id: string
  path: string
  matches: Match[]
}

export interface SearchResult {
  files: FileMatches[]
  total: number
  /** True when the search stopped at the limit. */
  capped: boolean
  /** Why the query cannot be searched, such as a broken regular expression. */
  error?: string
}

/** The most matches a search lists. */
export const MATCH_LIMIT = 2000
const PREVIEW_BEFORE = 14
const PREVIEW_LENGTH = 160

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** The regular expression of a query, or the reason it has none. */
export function pattern(query: string, options: SearchOptions): RegExp | string {
  let source = options.regex ? query : escape(query)
  if (options.wholeWord) source = `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`
  try {
    return new RegExp(source, options.caseSensitive ? "gmu" : "gimu")
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/**
 * Advances `re.lastIndex` past a zero-width match by one full Unicode code
 * point so `u`-mode regexes never land inside a UTF-16 surrogate pair.
 * Returns false at the end of `text`.
 */
function advanceEmpty(text: string, re: RegExp): boolean {
  if (re.lastIndex >= text.length) return false
  const cp = text.codePointAt(re.lastIndex)
  re.lastIndex += cp !== undefined && cp > 0xffff ? 2 : 1
  return true
}

/**
 * Expands a regex replacement template (`$$`, `$&`, `` $` ``, `$'`, `$1`..`$99`,
 * `$<name>`) directly from an existing match `m` in `text`, preserving
 * lookarounds and boundary assertions without re-matching `m[0]`.
 */
function expandReplacement(text: string, m: RegExpExecArray, replacement: string): string {
  const numCaptures = m.length - 1
  let out = ""
  let i = 0
  while (i < replacement.length) {
    const dollar = replacement.indexOf("$", i)
    if (dollar < 0 || dollar === replacement.length - 1) {
      out += replacement.slice(i)
      break
    }
    out += replacement.slice(i, dollar)
    const next = replacement[dollar + 1]!
    if (next === "$") {
      out += "$"
      i = dollar + 2
    } else if (next === "&") {
      out += m[0]
      i = dollar + 2
    } else if (next === "`") {
      out += text.slice(0, m.index)
      i = dollar + 2
    } else if (next === "'") {
      out += text.slice(m.index + m[0].length)
      i = dollar + 2
    } else if (next === "<" && m.groups !== undefined) {
      const close = replacement.indexOf(">", dollar + 2)
      if (close < 0) {
        out += "$<"
        i = dollar + 2
      } else {
        const name = replacement.slice(dollar + 2, close)
        out += m.groups[name] ?? ""
        i = close + 1
      }
    } else if (next >= "0" && next <= "9") {
      const d2 = replacement[dollar + 2]
      const two = d2 !== undefined && d2 >= "0" && d2 <= "9" ? Number(next + d2) : 0
      const one = Number(next)
      if (two >= 1 && two <= numCaptures) {
        out += m[two] ?? ""
        i = dollar + 3
      } else if (one >= 1 && one <= numCaptures) {
        out += m[one] ?? ""
        i = dollar + 2
      } else {
        out += "$"
        i = dollar + 1
      }
    } else {
      out += "$"
      i = dollar + 1
    }
  }
  return out
}

/** Every match of `re` in `text`, up to `limit`. Empty matches are skipped. */
export function matchesIn(text: string, re: RegExp, limit: number): Match[] {
  const out: Match[] = []
  re.lastIndex = 0
  let line = 1
  let counted = 0
  for (let m = re.exec(text); m && out.length < limit; m = re.exec(text)) {
    if (m[0].length === 0) {
      if (!advanceEmpty(text, re)) break
      continue
    }
    const from = m.index
    const to = from + m[0].length
    for (let at = text.indexOf("\n", counted); at >= 0 && at < from; at = text.indexOf("\n", at + 1)) {
      line++
      counted = at + 1
    }
    const lineStart = text.lastIndexOf("\n", from - 1) + 1
    const lineEnd = text.indexOf("\n", from)
    const start = Math.max(lineStart, from - PREVIEW_BEFORE)
    const end = Math.min(lineEnd < 0 ? text.length : lineEnd, start + PREVIEW_LENGTH)
    out.push({ from, to, line, preview: text.slice(start, end), previewFrom: from - start, previewTo: Math.min(to, end) - start })
  }
  return out
}

export function searchFiles(files: { id: string; path: string; text: string }[], query: string, options: SearchOptions): SearchResult {
  if (query.length === 0) return { files: [], total: 0, capped: false }
  const re = pattern(query, options)
  if (typeof re === "string") return { files: [], total: 0, capped: false, error: re }
  const out: FileMatches[] = []
  let total = 0
  for (const file of files) {
    if (total >= MATCH_LIMIT) break
    const matches = matchesIn(file.text, re, MATCH_LIMIT - total)
    if (matches.length === 0) continue
    total += matches.length
    out.push({ id: file.id, path: file.path, matches })
  }
  return { files: out, total, capped: total >= MATCH_LIMIT }
}

/** The commit origin of a replace across the project. */
export const REPLACE_ORIGIN = "replace"

/**
 * Replaces every match of the query in these texts and commits once, so the
 * replace is one change in the document and one undo step. In a regular
 * expression search `$1` and `$&` in `replacement` refer to the match.
 * Returns how many matches were replaced.
 */
export function replaceAll(doc: LoroDoc, texts: LoroText[], query: string, replacement: string, options: SearchOptions): number {
  const re = pattern(query, options)
  if (typeof re === "string" || query.length === 0) return 0
  let count = 0
  for (const text of texts) {
    const content = text.toString()
    const found: { from: number; to: number; insert: string }[] = []
    re.lastIndex = 0
    for (let m = re.exec(content); m; m = re.exec(content)) {
      if (m[0].length === 0) {
        if (!advanceEmpty(content, re)) break
        continue
      }
      const insert = options.regex ? expandReplacement(content, m, replacement) : replacement
      found.push({ from: m.index, to: m.index + m[0].length, insert })
    }
    // From the end, so earlier offsets stay valid.
    for (const f of found.reverse()) {
      text.delete(f.from, f.to - f.from)
      if (f.insert) text.insert(f.from, f.insert)
    }
    count += found.length
  }
  if (count > 0) doc.commit({ origin: REPLACE_ORIGIN })
  return count
}

export interface Heading {
  level: number
  title: string
  /** UTF-16 offset of the start of the heading's line. */
  from: number
  line: number
}

/** The headings of a Typst source: lines that start with one or more `=` and a space. */
export function headings(text: string): Heading[] {
  const out: Heading[] = []
  const re = /^[ \t]*(=+)[ \t]+(.+)$/gm
  let line = 1
  let counted = 0
  for (let m = re.exec(text); m; m = re.exec(text)) {
    for (let at = text.indexOf("\n", counted); at >= 0 && at < m.index; at = text.indexOf("\n", at + 1)) {
      line++
      counted = at + 1
    }
    const title = m[2]!.replace(/\s*<[\w:.-]+>\s*$/, "").trim()
    if (title) out.push({ level: m[1]!.length, title, from: m.index, line })
  }
  return out
}

/**
 * How well `text` answers a typed query, or undefined when it does not:
 * every character of the query must appear in order. The query as a whole
 * word or phrase ranks far above scattered letters; matches at the start of
 * a word and in a row rank higher.
 */
export function score(text: string, query: string): number | undefined {
  const q = query.toLowerCase().replace(/\s+/g, " ").trim()
  if (!q) return 0
  const t = text.toLowerCase()
  const whole = t.indexOf(q)
  if (whole >= 0) {
    const boundary = whole === 0 || /[\s/._-]/.test(t[whole - 1]!)
    return 100 + (boundary ? 20 : 0) + (t.length === q.length ? 10 : 0) - t.length * 0.001
  }
  let total = 0
  let from = 0
  let last = -2
  for (const ch of q.replace(/ /g, "")) {
    const found = t.indexOf(ch, from)
    if (found < 0) return undefined
    const boundary = found === 0 || /[\s/._-]/.test(t[found - 1]!)
    total += (found === last + 1 ? 3 : 0) + (boundary ? 2 : 0) - Math.min(found - from, 5) * 0.1
    last = found
    from = found + 1
  }
  return total - t.length * 0.001
}

/** `items` that answer the query, best first. An empty query keeps the order. */
export function rank<T>(items: T[], query: string, key: (item: T) => string, bonus: (item: T) => number = () => 0): T[] {
  if (!query.trim()) return items
  const scored: { item: T; score: number; at: number }[] = []
  items.forEach((item, at) => {
    const s = score(key(item), query)
    if (s !== undefined) scored.push({ item, score: s + bonus(item), at })
  })
  return scored.sort((a, b) => b.score - a.score || a.at - b.at).map((s) => s.item)
}
