/**
 * Syntax colours for Typst source. This is a line tokenizer, not a parser:
 * it marks comments, headings, strong and emphasised text, math, raw text,
 * labels, references, and the functions, keywords, strings and numbers of
 * code after a `#`. It is wrong in rare nestings and never slow.
 */
import { HighlightStyle, StreamLanguage, syntaxHighlighting, type StringStream } from "@codemirror/language"
import type { Extension } from "@codemirror/state"
import { tags as t } from "@lezer/highlight"

interface State {
  /** Depth of nested block comments. */
  comment: number
  /** The run of backticks that opened a raw block, when inside one. */
  raw: string
  math: boolean
  strong: boolean
  emph: boolean
  /** One entry per open bracket of code: the closing character. A `]` entry is markup inside code. */
  code: string[]
}

const KEYWORDS = /^(?:let|set|show|import|include|if|else|for|while|in|return|break|continue|context|as|not|and|or|none|auto|true|false)\b/
const IDENT = /^[A-Za-z_][\w-]*/
const URL_RE = /^https?:\/\/(?:[^\s\])>.,;:!?]|[.,;:!?](?=[^\s\])>]))+/
const WORD_CHAR = /[\p{L}\p{N}]/u

function inCode(state: State): boolean {
  const top = state.code[state.code.length - 1]
  return top !== undefined && top !== "]"
}

function code(stream: StringStream, state: State): string | null {
  if (stream.eatSpace()) return null
  const ch = stream.peek()!
  if (ch === '"') {
    stream.next()
    while (!stream.eol()) {
      const c = stream.next()
      if (c === "\\") stream.next()
      else if (c === '"') break
    }
    return "string"
  }
  if (stream.match(/^\d+(?:\.\d+)?(?:pt|mm|cm|in|em|fr|deg|rad|%)?/)) return "number"
  if (stream.match(KEYWORDS)) return "keyword"
  if (stream.match(IDENT)) return stream.peek() === "(" || stream.peek() === "[" ? "fn" : "variableName"
  stream.next()
  if (ch === "(" || ch === "{") state.code.push(ch === "(" ? ")" : "}")
  else if (ch === "[") state.code.push("]")
  else if (ch === state.code[state.code.length - 1]) {
    state.code.pop()
    // `#f(x)[body]` and `#f[a][b]`: a content block may follow.
    if (stream.peek() === "[" && !inCode(state)) {
      stream.next()
      state.code.push("]")
    }
  }
  return "punctuation"
}

function token(stream: StringStream, state: State): string | null {
  if (state.comment > 0) {
    while (!stream.eol()) {
      if (stream.match("*/")) {
        if (--state.comment === 0) break
      } else if (stream.match("/*")) state.comment++
      else stream.next()
    }
    return "comment"
  }
  if (state.raw) {
    while (!stream.eol()) {
      if (stream.match(state.raw)) {
        state.raw = ""
        break
      }
      stream.next()
    }
    return "monospace"
  }
  if (!inCode(state) && !state.math && stream.match(URL_RE)) {
    return "link"
  }
  if (stream.match("//")) {
    stream.skipToEnd()
    return "comment"
  }
  if (stream.match("/*")) {
    state.comment = 1
    return "comment"
  }
  const fence = stream.match(/^`+/) as RegExpMatchArray | null
  if (fence) {
    // Two backticks are an empty raw text.
    if (fence[0].length !== 2) state.raw = fence[0]
    return "monospace"
  }
  if (inCode(state)) return code(stream, state)
  if (state.math) {
    if (stream.eat("$")) {
      state.math = false
      return "processingInstruction"
    }
    if (stream.eat("\\")) stream.next()
    else if (!stream.match(/^[^$\\]+/)) stream.next()
    return "processingInstruction"
  }
  if (stream.sol()) {
    state.strong = state.emph = false
    if (stream.match(/^\s*=+\s/)) {
      stream.skipToEnd()
      return "heading"
    }
    if (stream.match(/^\s*(?:[-+]|\d+\.)\s/)) return "list"
  }
  const ch = stream.next()!
  if (ch === "\\") {
    stream.next()
    return "escape"
  }
  if (ch === "#") {
    if (stream.match(KEYWORDS)) {
      // The rest of a `#let x = ...` or `#set text(...)` line is code.
      state.code.push("\n")
      return "keyword"
    }
    if (stream.match(IDENT)) {
      while (stream.match(/^\.[A-Za-z_][\w-]*/)) {}
      if (stream.peek() === "(") {
        stream.next()
        state.code.push(")")
      } else if (stream.peek() === "[") {
        stream.next()
        state.code.push("]")
      }
      return "fn"
    }
    if (stream.peek() === "(" || stream.peek() === "{") {
      state.code.push(stream.next() === "(" ? ")" : "}")
      return "punctuation"
    }
    return "punctuation"
  }
  if (ch === "]" && state.code[state.code.length - 1] === "]") {
    state.code.pop()
    if (stream.peek() === "[" && !inCode(state)) {
      stream.next()
      state.code.push("]")
    }
    return "punctuation"
  }
  if (ch === "$") {
    state.math = true
    return "processingInstruction"
  }
  if (ch === "*") {
    state.strong = !state.strong
    return "strong"
  }
  if (ch === "_") {
    const prev = stream.pos >= 2 ? stream.string[stream.pos - 2]! : ""
    const next = stream.peek() ?? ""
    if (!state.emph) {
      if (!WORD_CHAR.test(prev) && next !== "" && !/\s/.test(next)) {
        state.emph = true
        return "emphasis"
      }
      return state.strong ? "strong" : null
    }
    if (!WORD_CHAR.test(next)) {
      state.emph = false
    }
    return "emphasis"
  }
  if (ch === "<" && stream.match(/^[\w:.-]+>/)) return "labelName"
  if (ch === "@" && stream.match(/^[\w:.-]*\w/)) return "link"
  if (/\s/.test(ch)) stream.eatSpace()
  else if (!/[(["']/.test(ch)) stream.match(/^[^\\#$*_<@`\]/\s(["']+/)
  return state.strong ? "strong" : state.emph ? "emphasis" : null
}

const language = StreamLanguage.define<State>({
  name: "typst",
  startState: () => ({ comment: 0, raw: "", math: false, strong: false, emph: false, code: [] }),
  copyState: (s) => ({ ...s, code: [...s.code] }),
  token(stream, state) {
    // A keyword line of code ends with its line.
    if (stream.sol() && state.code[state.code.length - 1] === "\n") state.code.pop()
    return token(stream, state)
  },
  tokenTable: { fn: t.function(t.variableName) },
  languageData: { commentTokens: { line: "//", block: { open: "/*", close: "*/" } }, closeBrackets: { brackets: ["(", "[", "{", '"', "$"] } },
})

/** Colours come from the style sheet's variables, so they follow the theme. */
const style = HighlightStyle.define([
  { tag: t.comment, color: "var(--color-syn-comment)", fontStyle: "italic" },
  { tag: t.heading, color: "var(--color-syn-heading)", fontWeight: "600" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.keyword, color: "var(--color-syn-keyword)" },
  { tag: t.function(t.variableName), color: "var(--color-syn-function)" },
  { tag: t.string, color: "var(--color-syn-string)" },
  { tag: t.number, color: "var(--color-syn-number)" },
  { tag: t.monospace, color: "var(--color-syn-raw)" },
  { tag: t.processingInstruction, color: "var(--color-syn-math)" },
  { tag: [t.labelName, t.link], color: "var(--color-syn-label)" },
  { tag: [t.punctuation, t.list, t.escape], color: "var(--color-syn-text)" },
])

export const typst: Extension = [language, syntaxHighlighting(style)]

/** Whether a file is highlighted as Typst. */
export const isTypst = (path: string): boolean => path.toLowerCase().endsWith(".typ")
