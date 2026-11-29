/**
 * What the benchmark (web/bench/measure.mjs) and the browser tests read from
 * `window.__nisaba`: timings of the preview, and the editor's text and
 * selection, which the page's DOM holds only for the lines on screen.
 */
export interface Metrics {
  typedAt: number
  firstPreviewMs: number
  cycles: Record<string, number>[]
  paint: Record<string, number>[]
  /** The whole text of the open file. */
  text: () => string
  /** Every selection range of the editor. */
  selections: () => { from: number; to: number }[]
  /** Puts text in place of the selection, as one edit, the way a paste does. */
  insert: (text: string) => void
}

export const metrics: Metrics = { typedAt: 0, firstPreviewMs: -1, cycles: [], paint: [], text: () => "", selections: () => [], insert: () => {} }
;(globalThis as unknown as { __nisaba: Metrics }).__nisaba = metrics
