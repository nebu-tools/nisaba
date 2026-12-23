import { clientToPagePoints } from "./jump"
export const singlePage = "Select text on one page at a time."
export class SelectionAnchor {
  private range?: Range
  set(range: Range) {
    this.range = range.cloneRange()
  }
  getBoundingClientRect() {
    return this.range?.getBoundingClientRect() ?? new DOMRect()
  }
}
function layer(node: Node) {
  return (node instanceof Element ? node : node.parentElement)?.closest(".page-text")
}
export function selectionPoints(root: HTMLElement, size: (page: number) => [number, number] | undefined, anchor: SelectionAnchor) {
  const sel = document.getSelection()
  if (!sel?.rangeCount || sel.isCollapsed) return
  const range = sel.getRangeAt(0)
  const first = layer(range.startContainer),
    last = layer(range.endContainer)
  if (!first || !last || !root.contains(first)) return
  if (first !== last) return singlePage
  const page = first.closest<HTMLElement>(".page")!
  const index = Number(page.dataset.index)
  const rects = Array.from(range.getClientRects()).filter((r) => r.width && r.height)
  const endpoint = (r: DOMRect, node: Node, end: boolean) => {
    const rtl = getComputedStyle(node.parentElement ?? first).direction === "rtl"
    const inset = Math.min(1, r.width / 2)
    return clientToPagePoints(
      end !== rtl ? r.right - inset : r.left + inset,
      r.top + r.height / 2,
      page.getBoundingClientRect(),
      size(index),
    )
  }
  if (!rects.length) return
  const a = endpoint(rects[0]!, range.startContainer, false),
    b = endpoint(rects.at(-1)!, range.endContainer, true)
  if (!a || !b) return
  anchor.set(range)
  return { type: "source-range-at" as const, page: index, x1: a.x, y1: a.y, x2: b.x, y2: b.y }
}
export function delegateMarks(root: HTMLElement, hit: (e: PointerEvent) => string[], activate: (ids: string[]) => void) {
  const controller = new AbortController(),
    options = { signal: controller.signal, capture: true }
  let press: { event: PointerEvent; ids: string[] } | undefined, timer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => {
    press = undefined
    clearTimeout(timer)
  }
  root.addEventListener(
    "pointerdown",
    (e) => {
      cancel()
      if (e.isPrimary && e.detail < 2 && !e.button && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        press = { event: e, ids: hit(e) }
        timer = setTimeout(cancel, 500)
      }
    },
    options,
  )
  const moved = (e: PointerEvent) =>
    !press || press.event.pointerId !== e.pointerId || Math.hypot(e.clientX - press.event.clientX, e.clientY - press.event.clientY) > 4
  document.addEventListener(
    "pointermove",
    (e) => {
      if (press && moved(e)) cancel()
    },
    options,
  )
  document.addEventListener(
    "pointerup",
    (e) => {
      if (!press || moved(e)) return cancel()
      const ids = hit(e).filter((id) => press!.ids.includes(id))
      cancel()
      if (ids.length)
        timer = setTimeout(() => {
          if (document.getSelection()?.isCollapsed) activate(ids)
        }, 250)
    },
    options,
  )
  document.addEventListener("scroll", cancel, options)
  document.addEventListener("pointercancel", cancel, options)
  document.addEventListener("keydown", cancel, options)
  document.addEventListener(
    "selectionchange",
    () => {
      if (!document.getSelection()?.isCollapsed) cancel()
    },
    options,
  )
  return {
    cancel,
    destroy() {
      cancel()
      controller.abort()
    },
  }
}
