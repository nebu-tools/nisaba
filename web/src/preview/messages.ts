/** Messages between the preview and its worker. */
import type { BibEntry, ImportPreview } from "../sync/references"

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
  | { type: "text"; path: string; text: string }
  | { type: "bytes"; path: string; bytes: Uint8Array; hash?: string }
  | { type: "remove"; path: string }
  /** Updates the synthesized `references.yml` from `[id, csl_json]` pairs. */
  | { type: "references"; entriesJson: string }
  | { type: "compile"; id: number; visible: number[]; scale: number }
  | { type: "render"; index: number; scale: number }
  /** Asks for the PDF of the compiled revision `compileId`. */
  | { type: "pdf"; request: number; compileId?: number }
  /** Parses imported references and runs pinakes duplicate detection. */
  | { type: "import-refs"; request: number; bytes: Uint8Array; format?: string; existingJson: string }
  /** Extracts BibTeX entries for `@` completion using pinakes. */
  | { type: "extract-bib"; request: number; text: string }
  /** Maps a point `(x, y)` in Typst points on page `index` to its source location. */
  | { type: "source-at"; request: number; compileId: number; index: number; x: number; y: number }
  /** Maps a UTF-16 offset in `path` to locations on compiled pages. */
  | { type: "preview-at"; request: number; compileId: number; path: string; offset: number }

export type FromWorker =
  | ({ type: "layout"; id: number; changed: number[] } & Compiled)
  /** `id` is the compile whose layout the page belongs to. */
  | { type: "page"; id: number; index: number; bitmap: ImageBitmap; runs: TextRun[]; pageSize: [number, number] }
  | { type: "done"; id: number; compileMs: number; renderMs: number; rendered: number; changed: number; hasMissingDeps?: boolean }
  /** The compiler is still downloading: the bytes received so far. */
  | { type: "loading"; received: number }
  /** The answer to a `pdf` request: the file, or why there is none. */
  | { type: "pdf"; request: number; bytes?: Uint8Array; error?: string }
  /** The answer to an `import-refs` request. */
  | { type: "import-refs"; request: number; preview?: ImportPreview; error?: string }
  /** The answer to an `extract-bib` request. */
  | { type: "extract-bib"; request: number; entries?: BibEntry[]; error?: string }
  /** The answer to a `source-at` request. */
  | { type: "source-at"; request: number; location?: SourceLocation }
  /** The answer to a `preview-at` request. */
  | { type: "preview-at"; request: number; locations: PreviewLocation[] }
  /** The paths of the files the worker has loaded: the compiler and the fonts in use. The page has them kept for offline use. */
  | { type: "fetched"; paths: string[] }
  /** The worker cannot go on: it could not start, a font did not load, or the compiler failed. */
  | { type: "failed"; message: string }
