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
import type { View } from "../app/api.gen"
import type { FileIndex } from "../sync/files"
import type { BibEntry, ImportPreview } from "../sync/references"
import { toOriginalRange } from "../sync/review"
import { metrics } from "../app/metrics"
import { keep } from "../app/shell"
import { fetchOk, untilMidnight } from "./apply"
import { Feed, indexStates } from "./feed"
import type { FromWorker, Problem, ToWorker } from "./messages"

export interface PreviewEvents {
  /** The problems of the newest compile. */
  problems(problems: Problem[]): void
  /** The preview failed and retries by itself, or it recovered (`undefined`). */
  failed(message: string | undefined): void
  /** Before the first pages: the bytes of the compiler received so far. */
  loading(received: number): void
  /** A layout arrived: how many pages the document has. */
  pages(count: number): void
}

export class Preview {
  private worker: Worker | undefined
  private readonly feed: Feed
  private readonly pages: HTMLDivElement[] = []
  private readonly visible = new Set<number>()
  private readonly stale = new Set<number>()
  private readonly observer: IntersectionObserver
  private readonly online = (): void => this.feed.retry()
  private typedAt = 0
  private sentAt = 0
  private readonly label: HTMLParagraphElement
  /** The newest compile failed, or the preview itself failed. */
  private compileFailed = false
  private previewFailed = false
  private midnight: ReturnType<typeof setTimeout> | undefined
  private readonly resized: ResizeObserver
  private width = 0
  private requests = 0
  private reviewView: View = "written"
  private readonly waiting = new Map<number, { resolve: (bytes: Uint8Array<ArrayBuffer>) => void; reject: (error: Error) => void }>()
  private readonly importWaiting = new Map<number, { resolve: (preview: ImportPreview) => void; reject: (error: Error) => void }>()
  private readonly bibWaiting = new Map<number, { resolve: (entries: BibEntry[]) => void; reject: (error: Error) => void }>()

  constructor(
    private readonly pane: HTMLElement,
    private readonly index: FileIndex,
    project: string,
    private readonly events: PreviewEvents,
    private readonly opened = performance.now(),
    private readonly references?: () => [string, string][],
  ) {
    this.observer = new IntersectionObserver((entries) => this.seen(entries), { root: pane, rootMargin: "100% 0px" })
    this.feed = new Feed({
      files: () => indexStates(this.index, this.reviewView),
      ...(this.references ? { references: this.references } : {}),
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
    this.label.textContent = "Showing the last version that compiled."
    this.label.hidden = true
    pane.append(this.label)
    // A pane that changed its width shows pages drawn for the old width: draw the visible ones again.
    let settle: ReturnType<typeof setTimeout> | undefined
    this.resized = new ResizeObserver(() => {
      if (Math.abs(pane.clientWidth - this.width) < 24) return
      this.width = pane.clientWidth
      clearTimeout(settle)
      settle = setTimeout(() => {
        for (let i = 0; i < this.pages.length; i++) this.stale.add(i)
        for (const i of this.visible) if (this.stale.delete(i)) this.post({ type: "render", index: i, scale: this.scale() })
      }, 150)
    })
    this.width = pane.clientWidth
    this.resized.observe(pane)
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
    this.label.hidden = !dimmed
  }

  /** Call after any change to the document. */
  changed(): void {
    this.feed.changed()
  }

  /** Changes which tracked-change view the preview typesets. */
  setView(view: View): void {
    if (this.reviewView === view) return
    this.reviewView = view
    this.feed.changed()
  }

  /** Retries at once after a failure. */
  retry(): void {
    this.feed.retry()
  }

  destroy(): void {
    this.feed.stop()
    clearTimeout(this.midnight)
    this.worker?.terminate()
    this.observer.disconnect()
    this.resized.disconnect()
    for (const { reject } of this.waiting.values()) reject(new Error("the preview was closed"))
    for (const { reject } of this.importWaiting.values()) reject(new Error("the preview was closed"))
    for (const { reject } of this.bibWaiting.values()) reject(new Error("the preview was closed"))
    window.removeEventListener("online", this.online)
  }

  /** Parses imported references and runs pinakes duplicate detection in the worker. */
  importReferences(bytes: Uint8Array, format: string | undefined, existing: [string, string][]): Promise<ImportPreview> {
    const request = ++this.requests
    return new Promise<ImportPreview>((resolve, reject) => {
      this.importWaiting.set(request, { resolve, reject })
      this.post({
        type: "import-refs",
        request,
        bytes,
        ...(format ? { format } : {}),
        existingJson: JSON.stringify(existing),
      })
    })
  }

  /** Extracts BibTeX entries from `.bib` text using pinakes in the worker. */
  extractBibEntries(text: string): Promise<BibEntry[]> {
    const request = ++this.requests
    return new Promise<BibEntry[]>((resolve, reject) => {
      this.bibWaiting.set(request, { resolve, reject })
      this.post({ type: "extract-bib", request, text })
    })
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

  /** Starts a fresh worker in place of the current one. */
  private start(): void {
    this.worker?.terminate()
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" })
    // A message the replaced worker sent before it stopped is not news.
    worker.onmessage = (event: MessageEvent<FromWorker>) => {
      if (this.worker === worker) this.receive(event.data)
    }
    worker.onerror = (event) => {
      event.preventDefault()
      this.feed.workerFailed(event.message || "the worker crashed")
    }
    worker.onmessageerror = () => this.feed.workerFailed("a message from the worker could not be read")
    this.worker = worker
    // The new worker has drawn nothing yet, and answers no request the old one got.
    for (let i = 0; i < this.pages.length; i++) this.stale.add(i)
    for (const { reject } of this.waiting.values()) reject(new Error("the preview restarted; try again"))
    this.waiting.clear()
    for (const { reject } of this.importWaiting.values()) reject(new Error("the preview restarted; try again"))
    this.importWaiting.clear()
    for (const { reject } of this.bibWaiting.values()) reject(new Error("the preview restarted; try again"))
    this.bibWaiting.clear()
  }

  private post(msg: ToWorker): void {
    if (msg.type === "compile") {
      this.typedAt = metrics.typedAt
      this.sentAt = performance.now()
    }
    this.worker?.postMessage(msg)
  }

  /** Device pixels per Typst point at the pane's width (A4 is 595 pt wide). */
  private scale(): number {
    return Math.min(4, ((this.pane.clientWidth - 32) / 595) * devicePixelRatio)
  }

  private seen(entries: IntersectionObserverEntry[]): void {
    for (const entry of entries) {
      const i = Number((entry.target as HTMLElement).dataset.index)
      if (entry.isIntersecting) {
        this.visible.add(i)
        if (this.stale.delete(i)) this.post({ type: "render", index: i, scale: this.scale() })
      } else this.visible.delete(i)
    }
  }

  private receive(msg: FromWorker): void {
    if (!this.feed.accepts(msg)) {
      // A page of an older compile: draw it again from the newest layout.
      if (msg.type === "page") this.stale.add(msg.index)
      return
    }
    if (msg.type === "failed") {
      this.feed.workerFailed(msg.message)
    } else if (msg.type === "loading") {
      this.events.loading(msg.received)
    } else if (msg.type === "fetched") {
      keep(msg.paths)
    } else if (msg.type === "pdf") {
      const waiting = this.waiting.get(msg.request)
      this.waiting.delete(msg.request)
      if (msg.bytes) waiting?.resolve(msg.bytes as Uint8Array<ArrayBuffer>)
      else waiting?.reject(new Error(msg.error ?? "no PDF"))
    } else if (msg.type === "import-refs") {
      const waiting = this.importWaiting.get(msg.request)
      this.importWaiting.delete(msg.request)
      if (msg.preview) waiting?.resolve(msg.preview)
      else waiting?.reject(new Error(msg.error ?? "import failed"))
    } else if (msg.type === "extract-bib") {
      const waiting = this.bibWaiting.get(msg.request)
      this.bibWaiting.delete(msg.request)
      if (msg.entries) waiting?.resolve(msg.entries)
      else waiting?.reject(new Error(msg.error ?? "extract failed"))
    } else if (msg.type === "layout") {
      const mapped = msg.problems.map((p) => {
        if (p.path === undefined || p.start === undefined) return p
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
      this.events.pages(msg.sizes.length)
      while (this.pages.length < msg.sizes.length) {
        const div = document.createElement("div")
        div.className = "page"
        div.dataset.index = String(this.pages.length)
        div.setAttribute("role", "img")
        div.setAttribute("aria-label", `Page ${this.pages.length + 1}`)
        this.pane.append(div)
        this.observer.observe(div)
        this.pages.push(div)
      }
      for (const div of this.pages.splice(msg.sizes.length)) {
        this.observer.unobserve(div)
        div.remove()
      }
      msg.sizes.forEach(([w, h], i) => (this.pages[i]!.style.aspectRatio = `${w} / ${h}`))
      for (const i of msg.changed) this.stale.add(i)
      this.compileFailed = !msg.ok
      this.dim()
    } else if (msg.type === "page") {
      this.stale.delete(msg.index)
      const t = performance.now()
      const { bitmap } = msg
      const pixels = bitmap.width * bitmap.height
      const div = this.pages[msg.index]
      if (div) {
        let canvas = div.querySelector("canvas")
        if (!canvas) {
          canvas = document.createElement("canvas")
          div.append(canvas)
        }
        canvas.width = bitmap.width
        canvas.height = bitmap.height
        canvas.getContext("bitmaprenderer")!.transferFromImageBitmap(bitmap)
      }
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
      for (const i of this.visible) if (this.stale.delete(i)) this.post({ type: "render", index: i, scale: this.scale() })
    }
  }
}
