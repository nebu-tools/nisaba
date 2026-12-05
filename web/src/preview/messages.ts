/** Messages between the preview and its worker. */
import type { BibEntry, ImportPreview } from "../sync/references"

export interface Problem {
  severity: "error" | "warning"
  message: string
  path?: string
  start?: number
  end?: number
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

export type FromWorker =
  | ({ type: "layout"; id: number; changed: number[] } & Compiled)
  /** `id` is the compile whose layout the page belongs to. */
  | { type: "page"; id: number; index: number; bitmap: ImageBitmap }
  | { type: "done"; id: number; compileMs: number; renderMs: number; rendered: number; changed: number; hasMissingDeps?: boolean }
  /** The compiler is still downloading: the bytes received so far. */
  | { type: "loading"; received: number }
  /** The answer to a `pdf` request: the file, or why there is none. */
  | { type: "pdf"; request: number; bytes?: Uint8Array; error?: string }
  /** The answer to an `import-refs` request. */
  | { type: "import-refs"; request: number; preview?: ImportPreview; error?: string }
  /** The answer to an `extract-bib` request. */
  | { type: "extract-bib"; request: number; entries?: BibEntry[]; error?: string }
  /** The paths of the files the worker has loaded: the compiler and the fonts in use. The page has them kept for offline use. */
  | { type: "fetched"; paths: string[] }
  /** The worker cannot go on: it could not start, a font did not load, or the compiler failed. */
  | { type: "failed"; message: string }
