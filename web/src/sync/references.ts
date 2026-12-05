/**
 * Project references stored in the Loro `references` root map.
 *
 * DESIGN.md section 7:
 * Each entry in `references` is keyed by a random id and holds one CSL-JSON
 * item as a JSON string. Editing an entry replaces the whole JSON string while
 * preserving any extra/unknown CSL-JSON fields untouched.
 */
import type { LoroDoc } from "loro-crdt"

export const REFERENCES_ORIGIN = "references"

export interface CslName {
  family?: string
  given?: string
  "non-dropping-particle"?: string
  "dropping-particle"?: string
  suffix?: string
  literal?: string
  [key: string]: unknown
}

export interface CslDate {
  "date-parts"?: (number | string)[][]
  literal?: string
  raw?: string
  circa?: boolean | string | number
  [key: string]: unknown
}

export interface CslItem {
  id?: string
  type?: string
  "citation-key"?: string
  title?: string
  author?: CslName[]
  editor?: CslName[]
  issued?: CslDate
  "container-title"?: string
  volume?: string | number
  issue?: string | number
  page?: string
  DOI?: string
  URL?: string
  [key: string]: unknown
}

export interface ReferenceRecord {
  /** Random Loro map key. */
  id: string
  /** Raw CSL-JSON string stored in Loro. */
  raw: string
  /** Parsed CSL-JSON object (holds all standard and unknown fields). */
  item: CslItem
  citationKey: string
  type: string
  title: string
  authors: string
  year?: number
  containerTitle: string
  volume: string
  issue: string
  page: string
  doi: string
}

export interface ReferenceEdit {
  citationKey: string
  type: string
  title: string
  /** Semicolon-separated list, e.g. "Adeyemi, Ada; Lind, Bo". */
  authors: string
  year: string
  containerTitle: string
  volume: string
  issue: string
  page: string
  doi: string
}

export interface ImportDiagnostic {
  severity: "info" | "warning" | "error"
  code: string
  message: string
  line?: number
  record?: number
  field?: string
}

export interface ImportedItem {
  index: number
  citation_key: string
  csl_json: string
  kind: string
  title: string
  authors: string
  year?: number
  container_title?: string
  doi?: string
}

export interface DuplicateMatch {
  imported_index: number
  other_kind: "existing" | "imported"
  existing_id?: string
  other_imported_index?: number
  relation: string
  score: number
  exact: boolean
  reasons: string[]
}

export interface ImportPreview {
  format?: string
  diagnostics: ImportDiagnostic[]
  items: ImportedItem[]
  matches: DuplicateMatch[]
}

export interface BibEntry {
  key: string
  title: string
  authors: string
  year?: number
}

export type ImportDecision =
  | { action: "add" }
  | { action: "skip" }
  | { action: "replace"; existingId: string }

const randomId = (): string => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("")

/** Formats one CSL name as `"Family, Given"` or its literal. */
export function formatCslName(name: CslName): string {
  if (typeof name.literal === "string" && name.literal.trim()) return name.literal.trim()
  const familyParts = [name["dropping-particle"], name["non-dropping-particle"], name.family]
    .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    .map((p) => p.trim())
  const family = familyParts.join(" ")
  const given = typeof name.given === "string" ? name.given.trim() : ""
  const suffix = typeof name.suffix === "string" ? name.suffix.trim() : ""
  if (!family && !given) return ""
  let out = family
  if (given) out = out ? `${out}, ${given}` : given
  if (suffix) out = given ? `${out}, ${suffix}` : `${out}, , ${suffix}`
  return out
}

/** Formats a CSL author/editor array as semicolon-separated names. */
export function formatCslAuthors(item: CslItem): string {
  const list = Array.isArray(item.author) && item.author.length > 0 ? item.author : Array.isArray(item.editor) ? item.editor : []
  return list.map(formatCslName).filter(Boolean).join("; ")
}

/** Parses semicolon-separated author strings (`"Family, Given; Org"`) into CSL names. */
export function parseAuthorsInput(input: string): CslName[] {
  return input
    .split(/[;\n]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part): CslName => {
      const comma = part.indexOf(",")
      if (comma >= 0) {
        const family = part.slice(0, comma).trim()
        const given = part.slice(comma + 1).trim()
        return given ? { family, given } : { family }
      }
      const words = part.split(/\s+/)
      if (words.length >= 2) {
        const family = words[words.length - 1]!
        const given = words.slice(0, -1).join(" ")
        return { family, given }
      }
      return { literal: part }
    })
}

/** Extracts the issue year from a CSL-JSON item, if present. */
export function extractYear(item: CslItem): number | undefined {
  const parts = item.issued?.["date-parts"]
  if (Array.isArray(parts) && Array.isArray(parts[0]) && parts[0].length > 0) {
    const y = Number(parts[0][0])
    if (Number.isInteger(y)) return y
  }
  const raw = item.issued?.raw ?? item.issued?.literal
  if (typeof raw === "string") {
    const m = /\b(\d{4})\b/.exec(raw)
    if (m) return Number(m[1])
  }
  return undefined
}

/** Reads every raw `[id, csl_json]` pair from the Loro `references` map, sorted by id. */
export function rawReferences(doc: LoroDoc): [string, string][] {
  const map = doc.getMap("references")
  const out: [string, string][] = []
  for (const id of map.keys()) {
    const val = map.get(id)
    if (typeof val === "string") out.push([id, val])
  }
  out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return out
}

/** Parses one CSL-JSON string into a `ReferenceRecord`. */
export function parseReferenceRecord(id: string, raw: string): ReferenceRecord | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
  const item = parsed as CslItem
  const citationKey =
    (typeof item["citation-key"] === "string" && item["citation-key"].trim()) ||
    (typeof item.id === "string" && item.id.trim()) ||
    id
  const year = extractYear(item)
  return {
    id,
    raw,
    item,
    citationKey,
    type: typeof item.type === "string" && item.type ? item.type : "article-journal",
    title: typeof item.title === "string" ? item.title : "",
    authors: formatCslAuthors(item),
    ...(year !== undefined ? { year } : {}),
    containerTitle: typeof item["container-title"] === "string" ? item["container-title"] : "",
    volume: item.volume !== undefined ? String(item.volume) : "",
    issue: item.issue !== undefined ? String(item.issue) : "",
    page: typeof item.page === "string" ? item.page : "",
    doi: typeof item.DOI === "string" ? item.DOI : "",
  }
}

/** `a`, `b`, …, `z`, `aa`, `ab`, … matching `pinakes::key::suffix`. */
function keySuffix(n: number): string {
  let k = n
  const chars: string[] = []
  for (;;) {
    chars.push(String.fromCharCode(97 + (k % 26)))
    if (k < 26) break
    k = Math.floor(k / 26) - 1
  }
  chars.reverse()
  return chars.join("")
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Lists all valid references in the document in deterministic order.
 * If two concurrent edits ever stored the same citation key, collisions are
 * resolved with the exact same `a`, `b`, … suffixing that `pinakes` applies
 * when generating `references.yml`, so the panel, `@` completion, and compiled
 * bibliography always agree on every key.
 */
export function listReferences(doc: LoroDoc): ReferenceRecord[] {
  const out: ReferenceRecord[] = []
  for (const [id, raw] of rawReferences(doc)) {
    const rec = parseReferenceRecord(id, raw)
    if (rec) out.push(rec)
  }
  // Match `hayagriva_from_csl` ordering `(rawKey, mapId)` so suffix assignment
  // matches `pinakes::assign_keys` identically.
  out.sort((a, b) => cmpStr(a.citationKey, b.citationKey) || cmpStr(a.id, b.id))

  const taken = new Set<string>()
  const assigned: Array<string | undefined> = out.map((rec) => {
    if (rec.citationKey && !taken.has(rec.citationKey)) {
      taken.add(rec.citationKey)
      return rec.citationKey
    }
    return undefined
  })
  for (let i = 0; i < out.length; i++) {
    if (assigned[i] !== undefined) continue
    const base = out[i]!.citationKey || out[i]!.id
    let n = 0
    let candidate = base
    while (taken.has(candidate)) {
      candidate = `${base}${keySuffix(n++)}`
    }
    taken.add(candidate)
    assigned[i] = candidate
    out[i] = { ...out[i]!, citationKey: candidate }
  }

  return out.sort((a, b) => a.citationKey.localeCompare(b.citationKey) || a.id.localeCompare(b.id))
}

/**
 * Applies edited fields to an existing CSL-JSON item while preserving all
 * extra/unknown fields untouched.
 */
export function applyReferenceEdit(base: CslItem, edit: ReferenceEdit): CslItem {
  const next: CslItem = { ...base }
  const setOrDelete = (key: string, value: string): void => {
    const trimmed = value.trim()
    if (trimmed) next[key] = trimmed
    else delete next[key]
  }
  setOrDelete("citation-key", edit.citationKey)
  const trimmedKey = edit.citationKey.trim()
  if (trimmedKey) next.id = trimmedKey
  else if (!next.id) next.id = randomId()
  next.type = edit.type.trim() || "article-journal"
  setOrDelete("title", edit.title)
  setOrDelete("container-title", edit.containerTitle)
  setOrDelete("volume", edit.volume)
  setOrDelete("issue", edit.issue)
  setOrDelete("page", edit.page)
  setOrDelete("DOI", edit.doi)

  const trimmedAuthors = edit.authors.trim()
  const originalAuthorsFormatted = formatCslAuthors(base)
  if (trimmedAuthors !== originalAuthorsFormatted) {
    if (trimmedAuthors) next.author = parseAuthorsInput(trimmedAuthors)
    else delete next.author
  }

  const trimmedYear = edit.year.trim()
  const originalYear = extractYear(base)
  if (trimmedYear !== (originalYear !== undefined ? String(originalYear) : "")) {
    const num = Number(trimmedYear)
    if (trimmedYear && Number.isInteger(num)) {
      const prevParts = base.issued?.["date-parts"]?.[0]
      const rest = Array.isArray(prevParts) ? prevParts.slice(1) : []
      next.issued = {
        ...(base.issued && typeof base.issued === "object" ? base.issued : {}),
        "date-parts": [[num, ...rest]],
      }
      delete next.issued.literal
      delete next.issued.raw
    } else if (!trimmedYear) {
      delete next.issued
    }
  }
  return next
}

/** Inserts a new CSL-JSON item into the Loro `references` map and returns its random id. */
export function addReference(doc: LoroDoc, cslJson: string): string {
  const id = randomId()
  doc.getMap("references").set(id, cslJson)
  doc.commit({ origin: REFERENCES_ORIGIN })
  return id
}

/** Replaces an existing reference entry in the Loro `references` map (whole-item replacement). */
export function updateReference(doc: LoroDoc, id: string, cslJson: string): void {
  doc.getMap("references").set(id, cslJson)
  doc.commit({ origin: REFERENCES_ORIGIN })
}

/** Deletes a reference entry from the Loro `references` map. */
export function deleteReference(doc: LoroDoc, id: string): void {
  doc.getMap("references").delete(id)
  doc.commit({ origin: REFERENCES_ORIGIN })
}

/**
 * Computes default per-item import decisions from `ImportPreview`:
 * - Exact or duplicate matches against an existing entry default to `"skip"`
 *   (user can switch to `"replace"` or `"add"`).
 * - Duplicate matches against an earlier item in the same import batch default
 *   to `"skip"`.
 * - Everything else defaults to `"add"`.
 */
export function defaultImportDecisions(preview: ImportPreview): ImportDecision[] {
  return preview.items.map((item) => {
    const dup = preview.matches.find((m) => m.imported_index === item.index && m.relation === "duplicate")
    if (dup) return { action: "skip" }
    return { action: "add" }
  })
}

/**
 * Applies the user's chosen import decisions in a single Loro commit.
 * Returns counts of added, replaced, and skipped items.
 */
export function applyImportDecisions(
  doc: LoroDoc,
  items: ImportedItem[],
  decisions: ImportDecision[],
): { added: number; replaced: number; skipped: number } {
  const map = doc.getMap("references")
  let added = 0
  let replaced = 0
  let skipped = 0
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    const decision = decisions[i] ?? { action: "add" }
    if (decision.action === "skip") {
      skipped++
      continue
    }
    if (decision.action === "replace") {
      // Retain the replaced record's citation key so existing `@key` citations stay valid.
      const prevRaw = map.get(decision.existingId)
      const prevRec =
        typeof prevRaw === "string" ? parseReferenceRecord(decision.existingId, prevRaw) : undefined
      let nextJson = item.csl_json
      if (prevRec?.citationKey) {
        try {
          const parsed = JSON.parse(item.csl_json) as CslItem
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            parsed["citation-key"] = prevRec.citationKey
            parsed.id = prevRec.citationKey
            nextJson = JSON.stringify(parsed)
          }
        } catch {
          // Keep incoming JSON unchanged if parsing unexpectedly fails.
        }
      }
      map.set(decision.existingId, nextJson)
      replaced++
    } else {
      map.set(randomId(), item.csl_json)
      added++
    }
  }
  if (added > 0 || replaced > 0) {
    doc.commit({ origin: REFERENCES_ORIGIN })
  }
  return { added, replaced, skipped }
}

/**
 * Lightweight BibTeX entry extractor used as a synchronous fallback when
 * parsing `.bib` files (e.g. in unit tests or before the WASM worker responds).
 */
export function extractBibEntriesFallback(text: string): BibEntry[] {
  const out: BibEntry[] = []
  const seen = new Set<string>()
  const headerRe = /@([a-zA-Z]+)\s*[{(]\s*([^,\s{}()]+)\s*,/g
  let match: RegExpExecArray | null
  while ((match = headerRe.exec(text)) !== null) {
    const kind = match[1]!.toLowerCase()
    if (kind === "comment" || kind === "preamble" || kind === "string") continue
    const key = match[2]!.trim()
    if (!key || seen.has(key)) continue
    seen.add(key)

    // Find the matching closing brace/paren to scope field extraction.
    const openPos = text.indexOf(match[0].includes("(") ? "(" : "{", match.index)
    let depth = 0
    let end = text.length
    for (let i = openPos; i < text.length; i++) {
      const ch = text[i]
      if (ch === "{" || ch === "(") depth++
      else if (ch === "}" || ch === ")") {
        depth--
        if (depth === 0) {
          end = i
          break
        }
      }
    }
    const body = text.slice(openPos + 1, end)
    const field = (name: string): string => {
      const re = new RegExp(`(?:^|[,\\s])${name}\\s*=\\s*(?:\\{([^{}]*(?:\\{[^{}]*\\}[^{}]*)*)\\}|"([^"]*)"|(\\d+))`, "i")
      const fm = re.exec(body)
      return (fm?.[1] ?? fm?.[2] ?? fm?.[3] ?? "").replace(/[{}]/g, "").replace(/\s+/g, " ").trim()
    }
    const title = field("title")
    const authors = field("author") || field("editor")
    const yearStr = field("year") || field("date")
    const ym = /\b(\d{4})\b/.exec(yearStr)
    const year = ym ? Number(ym[1]) : undefined
    out.push({ key, title, authors, ...(year !== undefined ? { year } : {}) })
  }
  return out
}
