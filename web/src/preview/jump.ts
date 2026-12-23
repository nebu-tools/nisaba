/**
 * Pure coordinate conversion and stale-compile helpers for the preview text
 * layer and source ↔ preview jumps.
 */
import type { TextRun } from "../compiler/protocol"

export interface PageRect {
  left: number
  top: number
  width: number
  height: number
}

/**
 * Converts a pointer event's `(clientX, clientY)` relative to a rendered
 * `.page` box into Typst points `(x, y)` from the page's top-left corner.
 */
export function clientToPagePoints(
  clientX: number,
  clientY: number,
  rect: PageRect,
  pageSize: [number, number] | undefined,
): { x: number; y: number } | undefined {
  if (!pageSize) return undefined
  const [pageW, pageH] = pageSize
  if (rect.width <= 0 || rect.height <= 0 || pageW <= 0 || pageH <= 0) return undefined
  const x = ((clientX - rect.left) / rect.width) * pageW
  const y = ((clientY - rect.top) / rect.height) * pageH
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined
  return {
    x: Math.min(pageW, Math.max(0, x)),
    y: Math.min(pageH, Math.max(0, y)),
  }
}

/** Computes CSS pixels per Typst point for a `.page` element's `--page-scale`. */
export function pageScalePxPerPt(pageWidthPx: number, pageWidthPt: number): number {
  if (pageWidthPx <= 0 || pageWidthPt <= 0) return 1
  return pageWidthPx / pageWidthPt
}

/** Computes percentage positioning and CSS metrics for one `TextRun` span. */
export function textRunLayout(
  run: TextRun,
  pageSize: [number, number],
): { leftPct: number; topPct: number; lineHeight: number; transform: [number, number, number, number] } {
  const [pageW, pageH] = pageSize
  const leftPct = pageW > 0 ? (run.x / pageW) * 100 : 0
  const topPct = pageH > 0 ? (run.y / pageH) * 100 : 0
  const lineHeight = run.height > 0 && run.size > 0 ? run.height / run.size : 1
  return { leftPct, topPct, lineHeight, transform: run.transform }
}

/**
 * Returns true only when a jump request's `compileId` still matches the
 * preview's active compiled layout.
 */
export function isFreshCompile(requestCompileId: number, currentCompileId: number): boolean {
  return requestCompileId > 0 && requestCompileId === currentCompileId
}

/**
 * Builds a CSS `transform` string composing the Typst 2x2 affine matrix
 * `[a, b, c, d]` with a local horizontal fit factor `scaleX`:
 * `M * diag(scaleX, 1) = [a * scaleX, b * scaleX, c, d]`.
 */
export function spanTransform(matrix: [number, number, number, number], scaleX: number): string {
  const sx = Number.isFinite(scaleX) && scaleX > 0 ? scaleX : 1
  const a = matrix[0] * sx
  const b = matrix[1] * sx
  const c = matrix[2]
  const d = matrix[3]
  if (Math.abs(b) < 1e-4 && Math.abs(c) < 1e-4 && Math.abs(d - 1) < 1e-4 && a > 0) {
    return Math.abs(a - 1) > 1e-3 ? `scaleX(${a})` : ""
  }
  return `matrix(${a}, ${b}, ${c}, ${d}, 0, 0)`
}
