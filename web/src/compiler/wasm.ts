import { format_typst, type JsLiveCompiler } from "../wasm-generated/nisaba_compile_wasm.js"
import type { Query, Results, ReadingBlock } from "./protocol"
export function readingBlocks(c: { reading_blocks?: () => string }): ReadingBlock[] {
  return JSON.parse(c.reading_blocks?.() ?? "[]")
}
export function answer(c: JsLiveCompiler, q: Query): Results[keyof Results] {
  const parse = (json?: string) => (json ? JSON.parse(json) : undefined)
  switch (q.type) {
    case "range-rects":
      return parse(c.range_rects(q.path, q.start, q.end))
    case "source-range-at":
      return parse(c.source_range_at(q.page, q.x1, q.y1, q.x2, q.y2))
    case "reading-blocks":
      return readingBlocks(c as JsLiveCompiler & { reading_blocks?: () => string })
    case "ide-complete":
      return parse(c.complete(q.path, q.offset, q.explicit))
    case "ide-tooltip":
      return parse(c.tooltip(q.path, q.offset))
    case "ide-outline":
      return parse(c.outline(q.path))
    case "ide-format":
      return format_typst(q.source)
    case "pdf-annotated":
      return c.pdf_with_annotations(false, q.comments)
    case "pdf-rendered-review":
      return c.pdf_rendered_review(false, q.comments, q.suggestions, q.annotations)
    case "pdf-plain":
      return c.pdf(q.archival)
  }
}
