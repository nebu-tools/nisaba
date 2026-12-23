/** Messages between the preview and its worker. */

export interface Problem {
  severity: "error" | "warning"
  message: string
  path?: string
  start?: number
  end?: number
}

/** One typeset text run on a page; mirrors `TextRun` in nisaba-compile-core. */
export interface TextRun {
  text: string
  x: number
  y: number
  width: number
  height: number
  size: number
  /** 2x2 affine linear matrix `[a, b, c, d]` in CSS `matrix(a, b, c, d, 0, 0)` order. */
  transform: [number, number, number, number]
}

export interface SourceLocation {
  path: string
  offset: number
}

export interface PreviewLocation {
  page: number
  x: number
  y: number
}

/** What one compile produced; mirrors `Compiled` in nisaba-compile-core. */
export interface Compiled {
  pages: string[]
  sizes: [number, number][]
  problems: Problem[]
  ok: boolean
  missing_fonts: number[]
  missing_packages: string[]
  used_packages?: string[]
}

export type ToWorker =
  | { type: "set-entry"; path: string }
  | (Query & { request: number; compileId: number })
  | { type: "text"; path: string; text: string }
  | { type: "bytes"; path: string; bytes: Uint8Array; hash?: string }
  | { type: "remove"; path: string }
  | { type: "compile"; id: number; visible: number[]; scale: number }
  | { type: "render"; index: number; scale: number }
  /** Asks for the PDF of the compiled revision `compileId`. */
  | { type: "pdf"; request: number; compileId?: number }
  /** Maps a point `(x, y)` in Typst points on page `index` to its source location. */
  | { type: "source-at"; request: number; compileId: number; index: number; x: number; y: number }
  /** Maps a UTF-16 offset in `path` to locations on compiled pages. */
  | { type: "preview-at"; request: number; compileId: number; path: string; offset: number }

export type FromWorker =
  | { type: "answer"; request: number; compileId: number; value?: Results[keyof Results]; error?: string }
  | ({ type: "layout"; id: number; changed: number[] } & Compiled)
  /** `id` is the compile whose layout the page belongs to. */
  | { type: "page"; id: number; index: number; bitmap: ImageBitmap; runs: TextRun[]; pageSize: [number, number] }
  | { type: "done"; id: number; compileMs: number; renderMs: number; rendered: number; changed: number; hasMissingDeps?: boolean }
  /** The compiler is still downloading: the bytes received so far. */
  | { type: "loading"; received: number }
  /** The answer to a `pdf` request: the file, or why there is none. */
  | { type: "pdf"; request: number; bytes?: Uint8Array; error?: string }
  /** The answer to a `source-at` request. */
  | { type: "source-at"; request: number; location?: SourceLocation }
  /** The answer to a `preview-at` request. */
  | { type: "preview-at"; request: number; locations: PreviewLocation[] }
  /** The worker cannot go on: it could not start, a font did not load, or the compiler failed. */
  | { type: "failed"; message: string }
export interface ReadingBlock {
  readonly id: string
  readonly kind:
    | "heading"
    | "paragraph"
    | "item"
    | "quote"
    | "equation"
    | "figure"
    | "table"
    | "caption"
    | "footnote"
    | "raw"
    | "reference-entry"
    | "other"
  readonly level?: number // headings and list depth
  readonly page: number
  readonly alt?: string // from the author
  readonly segments: ReadonlyArray<{
    readonly text: string // as typeset, with resolved numbers and citations
    readonly path?: string // absent when generated
    readonly start?: number // UTF-16, as in the other calls
    readonly end?: number
    readonly target?: string // block ID, for references
  }>
  readonly rows?: ReadonlyArray<ReadonlyArray<{ header: boolean; blocks: ReadonlyArray<ReadingBlock> }>>
}
export interface PageRect extends PreviewLocation {
  width: number
  height: number
}
export interface SourceRange {
  path: string
  start: number
  end: number
}
export interface Completion {
  replace_from: number
  replace_to: number
  items: { kind: string; label: string; apply: string | null; detail: string | null }[]
}
export type Query =
  | { type: "range-rects"; path: string; start: number; end: number }
  | { type: "source-range-at"; page: number; x1: number; y1: number; x2: number; y2: number }
  | { type: "reading-blocks" }
  | { type: "ide-complete"; path: string; offset: number; explicit: boolean }
  | { type: "ide-tooltip"; path: string; offset: number }
  | { type: "ide-outline"; path: string }
  | { type: "ide-format"; source: string }
  | { type: "pdf-annotated"; comments: string }
  | { type: "pdf-rendered-review"; comments: string; suggestions: string; annotations: boolean }
  | { type: "pdf-plain"; archival: boolean }
export interface Results {
  "range-rects": PageRect[]
  "source-range-at": SourceRange | undefined
  "reading-blocks": ReadingBlock[]
  "ide-complete": Completion | undefined
  "ide-tooltip": { kind: string; text: string } | undefined
  "ide-outline": { line: number; level: number; title: string; start_utf16: number; end_utf16: number }[]
  "ide-format": string
  "pdf-annotated": Uint8Array
  "pdf-rendered-review": Uint8Array
  "pdf-plain": Uint8Array
}
