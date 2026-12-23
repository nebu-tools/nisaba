import type { FileIndex } from "../sync/files"
import { toOriginalRange, toProjectedOffset } from "../sync/review"
import type { View } from "../api/api.gen"
import type { SourceRange, PageRect } from "../compiler/protocol"
import type { Preview } from "../preview/preview"
export interface Location {
  fileId: string
  fileRev: number
  from: number
  to: number
}
export class Locations {
  active: Location | undefined
  linked: Location | undefined
  private sequence = 0
  constructor(
    private index: FileIndex,
    private view: () => View,
  ) {}
  range(fileId: string, from: number, to: number): Location {
    return { fileId, fileRev: this.index.rev(fileId), from: Math.min(from, to), to: Math.max(from, to) }
  }
  valid(r: Location) {
    return this.index.rev(r.fileId) === r.fileRev && r.from >= 0 && r.to >= r.from && r.to <= (this.index.get(r.fileId)?.text?.length ?? -1)
  }
  original(r: SourceRange) {
    const file = this.index.at(r.path.replace(/^\/+/, ""))
    if (!file?.text) return
    const p = this.index.project(file.id, this.view())
    if (!p || r.start < 0 || r.end <= r.start || r.end > p.text.length) return
    const { start, end } = toOriginalRange(p, r.start, r.end)
    if (end - start !== r.end - r.start) return
    return this.range(file.id, start, end)
  }
  async rects(preview: Preview, r: Location): Promise<PageRect[]> {
    const p = this.index.project(r.fileId, this.view()),
      file = this.index.get(r.fileId)
    if (!this.valid(r) || !file || !p) return []
    const parts = p.segments.flatMap((s) => {
      const start = Math.max(s.originalStart, r.from),
        end = Math.min(s.originalStart + s.length, r.to)
      return start < end
        ? [preview.query({ type: "range-rects", path: file.path, start: toProjectedOffset(p, start), end: toProjectedOffset(p, end) })]
        : []
    })
    const rects = (await Promise.all(parts)).flat()
    return this.valid(r) ? rects : []
  }
  async focus(preview: Preview, r: Location, reveal = false) {
    const seq = ++this.sequence
    this.linked = r
    const file = this.index.get(r.fileId),
      p = this.index.project(r.fileId, this.view())
    if (reveal && file && p && this.valid(r)) await preview.jumpToSource(file.path, toProjectedOffset(p, r.from))
    const rects =
      file && p && r.from === r.to
        ? (await preview.pointsAt(file.path, toProjectedOffset(p, r.from))).map((pos) => ({ ...pos, width: 2, height: 12 }))
        : await this.rects(preview, r)
    if (seq === this.sequence && this.valid(r)) return rects
  }
  clear() {
    this.sequence++
    this.active = this.linked = undefined
  }
}
