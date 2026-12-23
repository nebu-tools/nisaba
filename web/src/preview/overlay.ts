import type { PageRect } from "../compiler/protocol"
export interface MarkRect extends PageRect {
  id: string
  kind: "comment" | "ins" | "del" | "linked"
}
export class Overlay {
  private pages = new Map<number, MarkRect[]>()
  set(rects: MarkRect[]) {
    this.pages.clear()
    for (const r of rects) {
      const list = this.pages.get(r.page) ?? []
      list.push(r)
      this.pages.set(r.page, list)
    }
  }
  hit(page: number, x: number, y: number) {
    return [
      ...new Set(
        this.pages
          .get(page)
          ?.filter((r) => r.kind !== "linked" && x >= r.x && y >= r.y && x <= r.x + r.width && y <= r.y + r.height)
          .map((r) => r.id),
      ),
    ]
  }
  paint(page: HTMLElement, [width, height]: [number, number], active?: string) {
    const layer = document.createElement("div")
    layer.className = "page-marks"
    layer.setAttribute("aria-hidden", "true")
    for (const r of this.pages.get(Number(page.dataset.index)) ?? []) {
      const node = document.createElement("i")
      node.dataset.mark = r.id
      // The stylesheet draws each kind, so an edit differs from a comment by more than its colour.
      node.dataset.kind = r.kind
      if (active === r.id) node.dataset.active = ""
      node.style.cssText = `left:${(100 * r.x) / width}%;top:${(100 * r.y) / height}%;width:${(100 * r.width) / width}%;height:${(100 * r.height) / height}%`
      layer.append(node)
    }
    page.querySelector(".page-marks")?.remove()
    page.insertBefore(layer, page.querySelector(".page-text"))
  }
}
