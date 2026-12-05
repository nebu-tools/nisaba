/**
 * CodeMirror `@` citation completion over the project's reference library
 * (`references` Loro map) and any `.bib` files in the file tree.
 *
 * Triggers only when `@` appears at the start of a line or immediately after
 * whitespace or opening punctuation `(`, `[`, `{`, so email addresses like
 * `ada@example.org` and other tokens never open the popup.
 */
import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete"

export interface CitationOption {
  key: string
  title: string
  authors: string
  year?: number
  /** Where the key comes from: `"library"` or the `.bib` file path. */
  source: string
}

/** Allowed characters immediately before `@` for a Typst citation. */
const BEFORE_AT = /^[\s([{]$/
/** Characters allowed inside a Typst citation key while typing (Unicode letters/marks/digits plus `_`, `.`, `:`, `-`). */
const KEY_RE = /@[\p{L}\p{M}\p{N}_.:-]*$/u

/** Formats the secondary detail line shown next to the citation key. */
export function citationDetail(item: CitationOption): string {
  const parts: string[] = []
  if (item.authors) parts.push(item.authors)
  if (item.year !== undefined) parts.push(String(item.year))
  if (item.title) parts.push(item.title)
  return parts.join(" · ")
}

/**
 * Builds a CodeMirror `CompletionSource` that queries `getCitations()` on
 * every `@` completion trigger.
 */
export function makeCitationCompletion(
  getCitations: () => CitationOption[],
): (context: CompletionContext) => CompletionResult | null {
  return (context: CompletionContext): CompletionResult | null => {
    const match = context.matchBefore(KEY_RE)
    if (!match) return null
    // Check the character immediately before `@`: must be start of line/doc or whitespace/opening punctuation.
    if (match.from > 0) {
      const prev = context.state.sliceDoc(match.from - 1, match.from)
      if (!BEFORE_AT.test(prev)) return null
    }
    const items = getCitations()
    if (items.length === 0) return null

    // Deduplicate by key (library entries take precedence over `.bib` duplicates).
    const seen = new Set<string>()
    const options: Completion[] = []
    for (const item of items) {
      if (!item.key || seen.has(item.key)) continue
      seen.add(item.key)
      const detail = citationDetail(item)
      options.push({
        label: `@${item.key}`,
        type: "keyword",
        ...(detail ? { detail } : {}),
        ...(item.title ? { info: `${item.title}${item.authors ? `\n${item.authors}` : ""}${item.year !== undefined ? ` (${item.year})` : ""}` } : {}),
      })
    }
    if (options.length === 0) return null
    return {
      from: match.from,
      options,
      validFor: /^@[\p{L}\p{M}\p{N}_.:-]*$/u,
    }
  }
}
