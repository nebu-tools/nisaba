import { CompilerBridge } from "../compiler/bridge"
import type { Query } from "../compiler/protocol"
/**
 * The page view: a column of page canvases fed by the preview worker.
 *
 * Rules (DESIGN.md section 8): the preview never shows a PDF, and a failed
 * compile shows its problems next to the last good pages, never a server
 * compile in their place. While the newest text does not compile, or the
 * preview has failed, those pages are dimmed and labelled. Only layouts and
 * pages of the newest compile reach the screen. At local midnight the
 * preview compiles again, so `datetime.today()` shows the new day. What is sent to the worker and when is decided by
 * `Feed` (feed.ts); this class owns the worker, the DOM and the metrics.
 */
import type { View } from "../api/api.gen"
import type { FileIndex } from "../sync/files"
import { toOriginalRange } from "../sync/review"
import { metrics } from "../metrics"
import { fetchOk, untilMidnight } from "../compiler/apply"
import { Feed, indexStates } from "./feed"
import { clientToPagePoints, isFreshCompile, pageScalePxPerPt, spanTransform, textRunLayout } from "./jump"
import type { FromWorker, PreviewLocation, Problem, SourceLocation, TextRun, ToWorker } from "../compiler/protocol"

export interface PreviewEvents {
  skipClick?(event: MouseEvent): boolean
  /** The problems of the newest compile. */
  problems(problems: Problem[]): void
  /** The preview failed and retries by itself, or it recovered (`undefined`). */
  failed(message: string | undefined): void
  /** Before the first pages: the bytes of the compiler received so far. */
  loading(received: number): void
  /** A layout arrived: how many pages the document has. */
  pages(count: number): void
  /** The user clicked in the preview; jump to this project file and original UTF-16 offset. */
  jumpToSource?(path: string, offset: number): void
}

export class Preview {
  get currentLayout() {
    return this.feed.state.kind === "idle" ? this.layoutCompileId : 0
  }
  private entry = "main.typ"
  private zoom = 1
  private ide: CompilerBridge | undefined
  async query<Q extends Query>(q: Q, signal?: AbortSignal) {
    const id = await this.feed.ensureCompiled()
    if (this.worker?.revision !== id || signal?.aborted) throw Error("Stale layout")
    if (this.reviewView === "written" || !q.type.startsWith("ide-")) return this.worker.query(q, signal)
    if (!this.ide) {
      const ide = new CompilerBridge((m) => {
        if (m.type === "page") m.bitmap.close()
        // The bridge terminates on both worker errors and explicit failures.
        if (m.type === "failed" && this.ide === ide) this.ide = undefined
      }, this.entry)
      this.ide = ide
      this.feed.replayAssets((msg) => ide.postMessage(msg))
      this.compileWritten(ide, id)
    }
    return this.ide.query(q, signal)
  }
  setEntry(path: string) {
    this.entry = path
    this.post({ type: "set-entry", path })
    this.changed()
  }
  setZoom(factor: number) {
    this.zoom = factor
    this.pages.forEach((p, i) => {
      p.style.width = String(factor * 100) + "%"
      this.stale.add(i)
    })
    this.updatePageScales()
    clearTimeout(this.zoomTimer)
    this.zoomTimer = setTimeout(() => {
      for (const index of this.visible) {
        if (this.stale.delete(index)) this.post({ type: "render", index, scale: this.scale(index) })
      }
    }, 120)
  }
  size(page: number) {
    return this.pageSizes[page]
  }
  private worker: CompilerBridge | undefined
  private readonly feed: Feed
  private readonly pages: HTMLDivElement[] = []
  private readonly visible = new Set<number>()
  private readonly stale = new Set<number>()
  private observer!: IntersectionObserver
  private observerRoot: Element | null | undefined
  private readonly online = (): void => this.feed.retry()
  private readonly onClick = (event: MouseEvent): void => {
    void this.handlePageClick(event)
  }
  private typedAt = 0
  private sentAt = 0
  private readonly label: HTMLParagraphElement
  /** The newest compile failed, or the preview itself failed. */
  private compileFailed = false
  private previewFailed = false
  private midnight: ReturnType<typeof setTimeout> | undefined
  private readonly resized: ResizeObserver
  private settle: ReturnType<typeof setTimeout> | undefined
  private zoomTimer: ReturnType<typeof setTimeout> | undefined
  private width = 0
  private requests = 0
  private reviewView: View = "written"
  private pageSizes: [number, number][] = []
  get layout() {
    return this.layoutCompileId
  }
  private layoutCompileId = 0
  private jumpMarker: HTMLDivElement | undefined
  private jumpMarkerTimer: ReturnType<typeof setTimeout> | undefined
  private readonly waiting = new Map<number, { resolve: (bytes: Uint8Array<ArrayBuffer>) => void; reject: (error: Error) => void }>()
  private readonly sourceAtWaiting = new Map<number, { compileId: number; resolve: (location: SourceLocation | undefined) => void }>()
  private readonly previewAtWaiting = new Map<number, { compileId: number; resolve: (locations: PreviewLocation[]) => void }>()

  constructor(
    private readonly pane: HTMLElement,
    private readonly index: FileIndex,
    project: string,
    private readonly events: PreviewEvents,
    private readonly opened = performance.now(),
  ) {
    this.ensureObserver()
    this.feed = new Feed({
      files: () => indexStates(this.index, this.reviewView),
      post: (msg) => this.post(msg),
      restart: () => this.start(),
      fetchAsset: async (hash, signal) =>
        new Uint8Array(await (await fetchOk(`/api/projects/${project}/assets/${hash}`, signal)).arrayBuffer()),
      view: () => ({ visible: [...this.visible], scale: this.scale() }),
      failed: (message) => {
        this.previewFailed = message !== undefined
        this.dim()
        this.events.failed(message)
      },
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout> | undefined),
    })
    this.label = document.createElement("p")
    this.label.className = "last-good note"
    this.label.hidden = true
    this.label.setAttribute("aria-hidden", "true")
    pane.append(this.label)
    // A pane that changed its width shows pages drawn for the old width: draw the visible ones again.

    this.resized = new ResizeObserver(() => {
      this.ensureObserver()
      this.updatePageScales()
      const w = pane.clientWidth
      if (w <= 0) return
      if (this.width !== 0 && Math.abs(w - this.width) < 4) return
      this.width = w
      clearTimeout(this.settle)
      this.settle = setTimeout(() => {
        for (let i = 0; i < this.pages.length; i++) this.stale.add(i)
        for (const i of this.visible) if (this.stale.delete(i)) this.post({ type: "render", index: i, scale: this.scale(i) })
      }, 150)
    })
    this.width = pane.clientWidth
    this.resized.observe(pane)
    pane.addEventListener?.("click", this.onClick)
    this.start()
    window.addEventListener("online", this.online)
    this.atMidnight()
  }

  private atMidnight(): void {
    this.midnight = setTimeout(() => {
      this.feed.changed()
      this.atMidnight()
    }, untilMidnight())
  }

  private dim(): void {
    const dimmed = this.pages.length > 0 && (this.compileFailed || this.previewFailed)
    this.pane.classList.toggle("dimmed", dimmed)
    // Inside a desk the words stand above the pages, with a way to the errors.
    const says = dimmed && !this.pane.closest?.("[data-desk]")
    this.label.textContent = says ? "Showing the last version without errors." : ""
    this.label.hidden = !says
    this.label.setAttribute("aria-hidden", String(!says))
  }

  /** Call after any change to the document. */
  changed(): void {
    this.feed.changed()
  }

  /** Changes which tracked-change view the preview typesets. */
  setView(view: View): void {
    if (this.reviewView === view) return
    if (view === "written") this.stopIde()
    this.reviewView = view
    this.feed.replay()
  }

  /** Retries at once after a failure. */
  retry(): void {
    this.feed.retry()
  }

  destroy(): void {
    this.feed.stop()
    clearTimeout(this.midnight)
    clearTimeout(this.settle)
    clearTimeout(this.zoomTimer)
    clearTimeout(this.jumpMarkerTimer)
    this.jumpMarker?.remove()
    this.pane.removeEventListener?.("click", this.onClick)
    this.layoutCompileId = 0
    this.worker?.terminate()
    this.stopIde()
    this.observer.disconnect()
    this.resized.disconnect()
    for (const { reject } of this.waiting.values()) reject(new Error("the preview was closed"))
    for (const { resolve } of this.sourceAtWaiting.values()) resolve(undefined)
    for (const { resolve } of this.previewAtWaiting.values()) resolve([])
    window.removeEventListener("online", this.online)
  }

  /**
   * The PDF of the newest source revision, made by the compiler in this
   * browser. Waits for any queued or in-flight compile to finish and rejects
   * if that revision has errors rather than exporting a stale layout.
   */
  async pdf(): Promise<Uint8Array<ArrayBuffer>> {
    for (;;) {
      const compileId = await this.feed.ensureCompiled()
      if (this.compileFailed) {
        throw new Error("The document has errors, so there is no PDF. The problems are listed under the preview.")
      }
      const request = ++this.requests
      const bytes = await new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
        this.waiting.set(request, { resolve, reject })
        this.post({ type: "pdf", request, compileId })
      })
      if (this.feed.compileId === compileId && this.feed.state.kind === "idle") return bytes
    }
  }

  /** Scrolls a page into view. */
  showPage(index: number): void {
    this.pages[index]?.scrollIntoView({ block: "start" })
  }

  /**
   * Jumps from a source file and projected UTF-16 offset to the matching
   * location in the preview, scrolling it into view and highlighting it.
   */
  async pointsAt(path: string, projectedOffset: number): Promise<PreviewLocation[]> {
    try {
      await this.feed.ensureCompiled()
    } catch {
      return []
    }
    const compileId = this.layoutCompileId || this.feed.compileId
    if (compileId <= 0) return []
    const request = ++this.requests
    const locations = await new Promise<PreviewLocation[]>((resolve) => {
      this.previewAtWaiting.set(request, { compileId, resolve })
      this.post({ type: "preview-at", request, compileId, path, offset: projectedOffset })
    })
    if (!isFreshCompile(compileId, this.layoutCompileId) || locations.length === 0) return []
    return locations
  }
  async jumpToSource(path: string, projectedOffset: number): Promise<boolean> {
    const locations = await this.pointsAt(path, projectedOffset)
    if (!locations.length) return false
    const target = locations[0]!
    const pageEl = this.pages[target.page]
    const size = this.pageSizes[target.page]
    if (!pageEl || !size || size[0] <= 0 || size[1] <= 0) return false

    if (this.stale.delete(target.page)) {
      this.post({ type: "render", index: target.page, scale: this.scale(target.page) })
    }

    const xPct = Math.min(100, Math.max(0, (target.x / size[0]) * 100))
    const yPct = Math.min(100, Math.max(0, (target.y / size[1]) * 100))
    const reducedMotion = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches
    const scroller = this.pane.closest<HTMLElement>("[data-desk]") ?? this.pane
    const targetY = pageEl.offsetTop + (pageEl.clientHeight * yPct) / 100
    const top = Math.max(0, targetY - scroller.clientHeight * 0.35)
    scroller.scrollTo({ top, behavior: reducedMotion ? "auto" : "smooth" })

    this.showJumpMarker(pageEl, xPct, yPct)
    return true
  }

  private showJumpMarker(pageEl: HTMLDivElement, xPct: number, yPct: number): void {
    clearTimeout(this.jumpMarkerTimer)
    this.jumpMarker?.remove()
    const marker = document.createElement("div")
    marker.className = "preview-jump-marker"
    marker.setAttribute("aria-hidden", "true")
    marker.style.left = `${xPct}%`
    marker.style.top = `${yPct}%`
    pageEl.append(marker)
    this.jumpMarker = marker
    this.jumpMarkerTimer = setTimeout(() => {
      marker.remove()
      if (this.jumpMarker === marker) this.jumpMarker = undefined
    }, 2200)
  }

  private async handlePageClick(event: MouseEvent): Promise<void> {
    if (event.button !== 0) return
    if (event.defaultPrevented || this.events.skipClick?.(event)) return
    const sel = window.getSelection()
    if (sel && !sel.isCollapsed) return
    const pageEl = (event.target as HTMLElement | null)?.closest<HTMLDivElement>(".page")
    if (!pageEl) return
    const index = Number(pageEl.dataset.index)
    if (!Number.isInteger(index) || index < 0) return
    const pts = clientToPagePoints(event.clientX, event.clientY, pageEl.getBoundingClientRect(), this.pageSizes[index])
    if (!pts) return
    const compileId = this.layoutCompileId
    if (compileId <= 0 || this.feed.state.kind !== "idle") return

    const request = ++this.requests
    const location = await new Promise<SourceLocation | undefined>((resolve) => {
      this.sourceAtWaiting.set(request, { compileId, resolve })
      this.post({ type: "source-at", request, compileId, index, x: pts.x, y: pts.y })
    })
    if (this.feed.state.kind !== "idle" || !isFreshCompile(compileId, this.layoutCompileId) || !location) return

    const normalized = location.path.replace(/^\/+/, "")
    const file = this.index.at(normalized)
    if (!file?.text) return
    let offset = location.offset
    if (this.reviewView !== "written") {
      const proj = this.index.project(file.id, this.reviewView)
      if (proj) offset = toOriginalRange(proj, offset, offset).start
    }
    this.events.jumpToSource?.(normalized, offset)
  }

  private updatePageScales(): void {
    const widths = this.pages.map((p) => p.clientWidth)
    for (let i = 0; i < this.pages.length; i++) {
      const size = this.pageSizes[i]
      const w = widths[i]!
      if (!size || w <= 0) continue
      this.pages[i]!.style.setProperty?.("--page-scale", String(pageScalePxPerPt(w, size[0])))
    }
  }

  private renderTextLayer(div: HTMLDivElement, runs: TextRun[], pageSize: [number, number]): void {
    const scale = pageScalePxPerPt(div.clientWidth, pageSize[0])
    div.style.setProperty?.("--page-scale", String(scale))
    let layer = div.querySelector<HTMLDivElement>(".page-text")
    if (!layer) {
      layer = document.createElement("div")
      layer.className = "page-text"
      div.append(layer)
    }
    const frag = document.createDocumentFragment()
    const items: { span: HTMLSpanElement; run: TextRun; transform: [number, number, number, number] }[] = []
    for (const run of runs) {
      if (!run.text) continue
      const { leftPct, topPct, lineHeight, transform } = textRunLayout(run, pageSize)
      const span = document.createElement("span")
      span.textContent = run.text
      span.style.left = `${leftPct}%`
      span.style.top = `${topPct}%`
      span.style.fontSize = `calc(${run.size} * var(--page-scale, 1) * 1px)`
      span.style.lineHeight = `${lineHeight}`
      frag.append(span)
      items.push({ span, run, transform })
    }
    layer.replaceChildren(frag)

    // Batch-read untransformed layout widths, then write full affine CSS transforms.
    if (div.clientWidth > 0) {
      const measured = items.map(({ span }) => span.offsetWidth)
      for (let i = 0; i < items.length; i++) {
        const { span, run, transform } = items[i]!
        const m = measured[i]!
        const target = run.width * scale
        const sx = m > 0 && target > 0 ? target / m : 1
        const tf = spanTransform(transform, sx)
        if (tf) span.style.transform = tf
      }
    }
  }

  /** Starts a fresh worker in place of the current one. */
  private start(): void {
    this.layoutCompileId = 0
    this.worker?.terminate()
    this.stopIde()
    this.worker = new CompilerBridge((m) => this.receive(m), this.entry)
    // The new worker has drawn nothing yet, and answers no request the old one got.
    for (let i = 0; i < this.pages.length; i++) this.stale.add(i)
    for (const { reject } of this.waiting.values()) reject(new Error("the preview restarted; try again"))
    this.waiting.clear()
    for (const { resolve } of this.sourceAtWaiting.values()) resolve(undefined)
    this.sourceAtWaiting.clear()
    for (const { resolve } of this.previewAtWaiting.values()) resolve([])
    this.previewAtWaiting.clear()
  }

  private stopIde(): void {
    this.ide?.terminate()
    this.ide = undefined
  }

  private compileWritten(ide: CompilerBridge, id: number): void {
    // A suggestion can change the written text without changing the displayed projection.
    for (const f of this.index.list()) if (f.text) ide.postMessage({ type: "text", path: f.path, text: f.text.toString() })
    ide.postMessage({ type: "compile", id, scale: this.scale(), visible: [-1] })
  }

  private post(msg: ToWorker): void {
    if (msg.type === "compile") {
      this.typedAt = metrics.typedAt
      this.sentAt = performance.now()
      if (this.ide) this.compileWritten(this.ide, msg.id)
    } else if (msg.type === "bytes" || msg.type === "remove" || msg.type === "set-entry") {
      this.ide?.postMessage(msg)
    }
    this.worker?.postMessage(msg)
  }

  private ensureObserver(): void {
    const root = this.pane.closest?.("[data-desk]") ?? null
    if (this.observer && root === this.observerRoot) return
    this.observer?.disconnect()
    this.observerRoot = root
    this.observer = new IntersectionObserver((entries) => this.seen(entries), { root, rootMargin: "100% 0px" })
    for (const div of this.pages) this.observer.observe(div)
  }

  /** Device pixels per Typst point at the page's real CSS width (falling back to pane width * zoom and A4 595 pt). */
  private scale(index?: number): number {
    const ptWidth = (index !== undefined ? this.pageSizes[index]?.[0] : this.pageSizes[0]?.[0]) || 595
    const pageWidth = index !== undefined ? this.pages[index]?.clientWidth : undefined
    const cssWidth = pageWidth && pageWidth > 0 ? pageWidth : this.pane.clientWidth * this.zoom
    const dpr = typeof devicePixelRatio === "number" && devicePixelRatio > 0 ? devicePixelRatio : 1
    return Math.max(0.5, Math.min(6, (cssWidth / ptWidth) * dpr))
  }

  private seen(entries: IntersectionObserverEntry[]): void {
    for (const entry of entries) {
      const i = Number((entry.target as HTMLElement).dataset.index)
      if (entry.isIntersecting) {
        this.visible.add(i)
        if (this.stale.delete(i)) this.post({ type: "render", index: i, scale: this.scale(i) })
      } else this.visible.delete(i)
    }
  }

  private receive(msg: FromWorker): void {
    if (msg.type === "answer") return
    if (!this.feed.accepts(msg)) {
      // A page of an older compile: draw it again from the newest layout.
      if (msg.type === "page") {
        msg.bitmap.close()
        this.stale.add(msg.index)
      }
      return
    }
    if (msg.type === "failed") {
      this.feed.workerFailed(msg.message)
    } else if (msg.type === "loading") {
      this.events.loading(msg.received)
    } else if (msg.type === "pdf") {
      const waiting = this.waiting.get(msg.request)
      this.waiting.delete(msg.request)
      if (msg.bytes) waiting?.resolve(msg.bytes as Uint8Array<ArrayBuffer>)
      else waiting?.reject(new Error(msg.error ?? "no PDF"))
    } else if (msg.type === "source-at") {
      const waiting = this.sourceAtWaiting.get(msg.request)
      this.sourceAtWaiting.delete(msg.request)
      if (waiting) waiting.resolve(isFreshCompile(waiting.compileId, this.layoutCompileId) ? msg.location : undefined)
    } else if (msg.type === "preview-at") {
      const waiting = this.previewAtWaiting.get(msg.request)
      this.previewAtWaiting.delete(msg.request)
      if (waiting) waiting.resolve(isFreshCompile(waiting.compileId, this.layoutCompileId) ? msg.locations : [])
    } else if (msg.type === "layout") {
      this.layoutCompileId = msg.id
      this.pageSizes = msg.sizes
      const mapped = msg.problems.map((p) => {
        if (p.path == null || p.start == null) return p
        const normalized = p.path.replace(/^\/+/, "")
        const file = this.index.at(normalized)
        if (!file?.text) return { ...p, path: normalized }
        if (this.reviewView === "written") return { ...p, path: normalized }
        const proj = this.index.project(file.id, this.reviewView)
        if (!proj) return { ...p, path: normalized }
        const range = toOriginalRange(proj, p.start, p.end ?? p.start)
        return { ...p, path: normalized, start: range.start, end: range.end }
      })
      this.events.problems(mapped)
      this.ensureObserver()
      while (this.pages.length < msg.sizes.length) {
        const div = document.createElement("div")
        div.className = "page"
        div.style.width = String(this.zoom * 100) + "%"
        div.dataset.index = String(this.pages.length)
        div.setAttribute("role", "group")
        div.setAttribute("aria-label", `Page ${this.pages.length + 1}`)
        this.pane.append(div)
        this.observer.observe(div)
        this.pages.push(div)
      }
      for (const div of this.pages.splice(msg.sizes.length)) {
        this.visible.delete(Number(div.dataset.index))
        this.stale.delete(Number(div.dataset.index))
        this.observer.unobserve(div)
        div.remove()
      }
      msg.sizes.forEach(([w, h], i) => (this.pages[i]!.style.aspectRatio = `${w} / ${h}`))
      this.updatePageScales()
      for (const i of msg.changed) this.stale.add(i)
      this.compileFailed = !msg.ok
      this.events.pages(msg.sizes.length)
      this.dim()
    } else if (msg.type === "page") {
      this.stale.delete(msg.index)
      const t = performance.now()
      const { bitmap, runs, pageSize } = msg
      this.pageSizes[msg.index] = pageSize
      const pixels = bitmap.width * bitmap.height
      const div = this.pages[msg.index]
      if (div) {
        let canvas = div.querySelector("canvas")
        if (!canvas) {
          canvas = document.createElement("canvas")
          canvas.setAttribute("aria-hidden", "true")
          div.prepend(canvas)
        }
        canvas.width = bitmap.width
        canvas.height = bitmap.height
        canvas.getContext("bitmaprenderer")!.transferFromImageBitmap(bitmap)
        this.renderTextLayer(div, runs, pageSize)
      } else bitmap.close()
      metrics.paint.push({ pixels, domMs: performance.now() - t })
    } else {
      const typed = this.typedAt
      const sent = this.sentAt
      const received = performance.now()
      this.typedAt = 0
      // Measure to the frame that shows the new pages.
      requestAnimationFrame(() => {
        const now = performance.now()
        if (metrics.firstPreviewMs < 0 && this.pages.length > 0) metrics.firstPreviewMs = now - this.opened
        if (typed > 0) {
          metrics.cycles.push({
            keystrokeToPaint: now - typed,
            toSend: sent - typed,
            workerRoundTrip: received - sent,
            toFrame: now - received,
            compileMs: msg.compileMs,
            renderMs: msg.renderMs,
            rendered: msg.rendered,
            changed: msg.changed,
          })
        }
      })
      this.feed.done(msg.id, msg.hasMissingDeps)
      for (const i of this.visible) if (this.stale.delete(i)) this.post({ type: "render", index: i, scale: this.scale(i) })
    }
  }
}
