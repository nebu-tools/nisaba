import { Overlay, type MarkRect } from "./overlay"
import { clientToPagePoints } from "./jump"
import { delegateMarks, selectionPoints, SelectionAnchor } from "./selection"
import type { Preview } from "./preview"
import type { ReadingBlock, SourceRange } from "../compiler/protocol"

export function placeNotes(notes: readonly { anchor: number; height: number }[], active = -1, minTop = 0) {
  if (!notes.length) return []
  const y: number[] = []
  let k = active >= 0 && active < notes.length ? active : 0
  y[k] = notes[k]!.anchor
  for (let i = k - 1; i >= 0; i--) y[i] = Math.min(notes[i]!.anchor, y[i + 1]! - 8 - notes[i]!.height)
  if (y[0]! < minTop) {
    k = 0
    y[0] = minTop
  }
  for (let i = k + 1; i < notes.length; i++) y[i] = Math.max(notes[i]!.anchor, y[i - 1]! + notes[i - 1]!.height + 8)
  return y
}
export interface DeskNodes {
  scroll: HTMLElement
  scene: HTMLElement
  paperLane: HTMLElement
  noteLane: HTMLElement
  tie: SVGSVGElement
}
export type DeskEvent =
  { type: "marks"; ids: string[] } | { type: "selection"; range?: SourceRange; error?: string } | { type: "blocks"; blocks: ReadingBlock[] }
export class ReviewDesk {
  readonly anchor = new SelectionAnchor()
  private overlay = new Overlay()
  private frame = 0
  private revision = 0
  private active: string | undefined
  private gesture: ReturnType<typeof delegateMarks>
  private cleanup = new AbortController()
  private resize = new ResizeObserver(() => this.schedule())
  private dpr = devicePixelRatio
  private zoom = 1
  private lastRects: MarkRect[] = []
  private mode = "pages"
  private membership = new MutationObserver(() => this.schedule())
  private observed = new Set<HTMLElement>()
  private previous: { id: string; top: number } | undefined
  private hit = (event: MouseEvent) => {
    const el = (event.target as Element)?.closest<HTMLElement>(".page")
    if (!el) return []
    const page = Number(el.dataset.index)
    const p = clientToPagePoints(event.clientX, event.clientY, el.getBoundingClientRect(), this.preview.size(page))
    return p ? this.overlay.hit(page, p.x, p.y) : []
  }
  skipClick = (e: MouseEvent) => !e.altKey && this.hit(e).length > 0
  constructor(
    private nodes: DeskNodes,
    private preview: Preview,
    private emit: (e: DeskEvent) => void,
  ) {
    const { paperLane, scroll, noteLane } = nodes
    const { signal } = this.cleanup
    this.gesture = delegateMarks(paperLane, this.hit, (ids) => emit({ type: "marks", ids }))
    this.resize.observe(paperLane)
    this.resize.observe(noteLane)
    this.membership.observe(noteLane, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-note-id"] })
    paperLane.addEventListener("scroll", this.schedule, { signal })
    window.addEventListener(
      "resize",
      () => {
        if (devicePixelRatio !== this.dpr) {
          this.dpr = devicePixelRatio
          preview.setZoom(this.zoom)
        }
        this.schedule()
      },
      { signal },
    )
    scroll.addEventListener(
      "pointerdown",
      (e) => {
        const card = (e.target as Element).closest<HTMLElement>("[data-note-id]")
        this.previous = card ? { id: card.dataset.noteId!, top: card.getBoundingClientRect().top } : undefined
      },
      { signal },
    )
    document.addEventListener(
      "selectionchange",
      async () => {
        const revision = ++this.revision
        const points = selectionPoints(paperLane, (p) => preview.size(p), this.anchor)
        if (!points) return
        if (typeof points === "string") return emit({ type: "selection", error: points })
        const layout = preview.currentLayout
        if (!layout) return
        const range = await preview.query(points, signal).catch(() => undefined)
        if (revision === this.revision && layout === preview.currentLayout && !signal.aborted)
          emit(range ? { type: "selection", range } : { type: "selection", error: "This selection has no source range." })
      },
      { signal },
    )
  }
  setZoom(factor: number, clientY = this.nodes.scroll.getBoundingClientRect().top) {
    const { scroll } = this.nodes
    const offset = clientY - scroll.getBoundingClientRect().top
    const top = ((scroll.scrollTop + offset) * factor) / this.zoom - offset
    this.zoom = factor
    this.preview.setZoom(factor)
    scroll.scrollTop = top
    this.schedule()
  }
  async setMode(mode: "pages" | "text") {
    this.mode = mode
    this.nodes.paperLane.hidden = mode === "text"
    this.nodes.tie.style.display = mode === "text" ? "none" : ""
    if (mode === "text") {
      const blocks = await this.preview.query({ type: "reading-blocks" }, this.cleanup.signal)
      if (this.mode === mode) this.emit({ type: "blocks", blocks })
    } else this.schedule()
  }
  update(rects: MarkRect[], active?: string) {
    this.active = active
    if (this.lastRects !== rects) this.gesture.cancel()
    this.lastRects = rects
    this.overlay.set(rects)
    for (const page of this.nodes.paperLane.querySelectorAll<HTMLElement>(".page")) {
      const size = this.preview.size(Number(page.dataset.index))
      if (size) this.overlay.paint(page, size, active)
    }
    this.schedule()
  }
  private schedule = () => {
    if (!this.frame) this.frame = requestAnimationFrame(() => this.layout())
  }
  private layout() {
    this.frame = 0
    const { scroll, scene, paperLane, noteLane, tie } = this.nodes
    const origin = scene.getBoundingClientRect()
    const paper = paperLane.getBoundingClientRect()
    const notes = noteLane.getBoundingClientRect()
    const first = new Map<string, DOMRect>()
    for (const mark of paperLane.querySelectorAll<HTMLElement>("[data-mark]"))
      if (!first.has(mark.dataset.mark!)) first.set(mark.dataset.mark!, mark.getBoundingClientRect())
    const loose = noteLane.querySelector<HTMLElement>("[data-loose-notes]")
    const cards = noteLane.querySelectorAll<HTMLElement>("[data-placed-notes] [data-note-id]")
    const observed = new Set(cards)
    if (loose) observed.add(loose)
    for (const old of this.observed) if (!observed.has(old)) this.resize.unobserve(old)
    for (const node of observed) if (!this.observed.has(node)) this.resize.observe(node, { box: "border-box" })
    this.observed = observed
    const minTop = loose ? loose.getBoundingClientRect().bottom - origin.top + 8 : 0
    const list = Array.from(cards, (card) => {
      const id = card.dataset.noteId!,
        rect = first.get(id)
      return {
        card,
        id,
        rect,
        height: card.getBoundingClientRect().height,
        anchor: rect ? rect.top - origin.top - 4 : paper.bottom - origin.top,
      }
    }).sort((a, b) => a.anchor - b.anchor || (a.rect?.left ?? 0) - (b.rect?.left ?? 0) || a.id.localeCompare(b.id))
    const k = list.findIndex((n) => n.id === this.active)
    const y = placeNotes(list, k, minTop)
    const h = Math.max(minTop, paper.bottom - origin.top, list.length ? y.at(-1)! + list.at(-1)!.height + 24 : 0)
    const before = scroll.scrollTop
    scene.style.height = this.mode === "pages" ? h + "px" : ""
    list.forEach(({ card }, i) => card.style.setProperty("--note-y", this.mode === "pages" ? y[i] + "px" : "0px"))
    tie.replaceChildren()
    const r = list[k]?.rect
    if (this.mode === "pages" && r) {
      const edge = paper.right - origin.left,
        bottom = r.bottom - origin.top + 1
      for (const [d, color, opacity] of [
        [`M${r.right - origin.left} ${bottom}H${edge}`, "#2A3F98", "0.25"],
        [`M${edge} ${bottom}L${notes.left - origin.left} ${y[k]! + 14}`, "var(--color-accent)", "1"],
      ] as const) {
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path")
        path.setAttribute("d", d)
        path.setAttribute("stroke", color)
        path.setAttribute("stroke-opacity", opacity)
        path.setAttribute("fill", "none")
        tie.append(path)
      }
      if (this.previous?.id === this.active && this.previous) scroll.scrollTop = before + origin.top + y[k]! - this.previous.top
    }
    this.previous = undefined
  }
  destroy() {
    this.cleanup.abort()
    this.gesture.destroy()
    this.membership.disconnect()
    this.resize.disconnect()
    cancelAnimationFrame(this.frame)
  }
}
