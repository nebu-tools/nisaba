/** Messages between the preview and its worker. */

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
}

export type ToWorker =
  | { type: "text"; path: string; text: string }
  | { type: "bytes"; path: string; bytes: Uint8Array }
  | { type: "remove"; path: string }
  | { type: "compile"; id: number; visible: number[]; scale: number }
  | { type: "render"; index: number; scale: number }
  /** Asks for the PDF of the compiled revision `compileId`. */
  | { type: "pdf"; request: number; compileId?: number }

export type FromWorker =
  | ({ type: "layout"; id: number; changed: number[] } & Compiled)
  /** `id` is the compile whose layout the page belongs to. */
  | { type: "page"; id: number; index: number; bitmap: ImageBitmap }
  | { type: "done"; id: number; compileMs: number; renderMs: number; rendered: number; changed: number }
  /** The compiler is still downloading: the bytes received so far. */
  | { type: "loading"; received: number }
  /** The answer to a `pdf` request: the file, or why there is none. */
  | { type: "pdf"; request: number; bytes?: Uint8Array; error?: string }
  /** The paths of the files the worker has loaded: the compiler and the fonts in use. The page has them kept for offline use. */
  | { type: "fetched"; paths: string[] }
  /** The worker cannot go on: it could not start, a font did not load, or the compiler failed. */
  | { type: "failed"; message: string }
