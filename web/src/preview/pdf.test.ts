import { LoroDoc } from "loro-crdt/nodejs"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createTextFile, FileIndex } from "../sync/files"
import type { FromWorker, ToWorker } from "../compiler/protocol"

vi.mock("../loro", () => import("loro-crdt/nodejs"))

/** Minimal fake Worker that mimics worker.ts's compile + PDF handling. */
class FakeWorker {
  static instances: FakeWorker[] = []
  onmessage: ((event: MessageEvent<FromWorker>) => void) | null = null
  onerror: ((event: ErrorEvent) => void) | null = null
  onmessageerror: (() => void) | null = null
  posted: ToWorker[] = []
  files = new Map<string, string>()
  lastOk = false
  lastPdf = new Uint8Array([0])
  /** Controls whether incoming compiles finish automatically or wait for manual flush. */
  holdCompiles = false
  private held: (() => void)[] = []

  constructor() {
    FakeWorker.instances.push(this)
  }

  postMessage(msg: ToWorker): void {
    this.posted.push(msg)
    if (msg.type === "text") {
      this.files.set(msg.path, msg.text)
    } else if (msg.type === "compile") {
      const finish = (): void => {
        const text = this.files.get("main.typ") ?? ""
        const ok = !text.includes("#broken")
        this.lastOk = ok
        if (ok) this.lastPdf = new TextEncoder().encode(`PDF:${text}`)
        this.emit({
          type: "layout",
          id: msg.id,
          changed: [0],
          pages: ok ? [text] : ["stale"],
          sizes: [[595, 842]],
          problems: ok ? [] : [{ severity: "error", message: "syntax error", path: "main.typ", start: 0, end: 7 }],
          ok,
          missing_fonts: [],
          missing_packages: [],
        })
        this.emit({ type: "done", id: msg.id, compileMs: 1, renderMs: 0, rendered: 0, changed: 1 })
      }
      if (this.holdCompiles) this.held.push(finish)
      else queueMicrotask(finish)
    } else if (msg.type === "ide-outline") {
      queueMicrotask(() => this.emit({ type: "answer", request: msg.request, compileId: msg.compileId, value: [] }))
    } else if (msg.type === "pdf") {
      queueMicrotask(() => {
        if (!this.lastOk) {
          this.emit({ type: "pdf", request: msg.request, error: "syntax error" })
        } else {
          this.emit({ type: "pdf", request: msg.request, bytes: this.lastPdf.slice() })
        }
      })
    }
  }

  flushCompiles(): void {
    const list = this.held
    this.held = []
    for (const fn of list) fn()
  }

  terminate = vi.fn()

  private emit(data: FromWorker): void {
    this.onmessage?.({ data } as MessageEvent<FromWorker>)
  }
}

describe("Preview worker routing and PDF revision consistency", () => {
  afterEach(() => {
    FakeWorker.instances = []
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function stubDom(opts: { clientWidth?: number; dpr?: number; desk?: object | null } = {}): HTMLElement & {
    triggerResize: () => void
    triggerIntersect: (index: number, isIntersecting: boolean) => void
    observerRoots: (Element | null | undefined)[]
    pages: Record<string, unknown>[]
  } {
    const observerRoots: (Element | null | undefined)[] = []
    let ioCallback: ((entries: IntersectionObserverEntry[]) => void) | undefined
    let roCallback: (() => void) | undefined
    const pages: Record<string, unknown>[] = []
    let currentDesk: object | null = opts.desk ?? null

    vi.stubGlobal("Worker", FakeWorker)
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: (entries: IntersectionObserverEntry[]) => void, init?: IntersectionObserverInit) {
          ioCallback = cb
          observerRoots.push((init?.root as Element | null | undefined) ?? null)
        }
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    )
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          roCallback = cb
        }
        observe(): void {}
        disconnect(): void {}
      },
    )
    vi.stubGlobal("devicePixelRatio", opts.dpr ?? 1)
    vi.stubGlobal("requestAnimationFrame", (fn: () => void) => setTimeout(fn, 0))
    vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {} })
    const makeEl = () => {
      const style: Record<string, unknown> = { setProperty: vi.fn() }
      const el = {
        className: "",
        textContent: "",
        hidden: false,
        dataset: {} as Record<string, string>,
        style,
        clientWidth: opts.clientWidth ?? 600,
        classList: { toggle: () => {} },
        setAttribute: () => {},
        closest: (selector: string) => (selector === "[data-desk]" ? currentDesk : null),
        append: (child: Record<string, unknown>) => {
          if (child.className === "page") pages.push(child)
        },
        remove: () => {},
        querySelector: () => null,
      }
      return el
    }
    vi.stubGlobal("document", { createElement: makeEl })
    const pane = makeEl()
    return Object.assign(pane, {
      setDesk(desk: object | null) {
        currentDesk = desk
      },
      triggerResize: () => roCallback?.(),
      triggerIntersect: (index: number, isIntersecting: boolean) => {
        const target = pages[index] ?? { dataset: { index: String(index) } }
        ioCallback?.([{ target, isIntersecting } as unknown as IntersectionObserverEntry])
      },
      observerRoots,
      pages,
    }) as unknown as HTMLElement & {
      triggerResize: () => void
      triggerIntersect: (index: number, isIntersecting: boolean) => void
      observerRoots: (Element | null | undefined)[]
      pages: Record<string, unknown>[]
    }
  }

  const outline = { type: "ide-outline", path: "main.typ" } as const

  async function setupPreview() {
    const pane = stubDom()
    const { Preview } = await import("./preview")
    const doc = new LoroDoc()
    createTextFile(doc, "main.typ", "Written text")
    const index = new FileIndex(doc)
    const preview = new Preview(pane, index, "p1", { problems: vi.fn(), failed: vi.fn(), loading: vi.fn(), pages: vi.fn() })
    return { preview, index }
  }

  it("releases the applied view's IDE worker and routes written queries to the new primary", async () => {
    const { preview, index } = await setupPreview()
    try {
      await preview.query(outline)
      expect(FakeWorker.instances[0]!.posted.at(-1)).toMatchObject(outline)
      preview.setView("applied")
      await preview.query(outline)
      const ide = FakeWorker.instances[2]!
      expect(ide.posted.at(-1)).toMatchObject(outline)
      preview.setView("written")
      expect(ide.terminate).toHaveBeenCalledOnce()
      await preview.query(outline)
      expect(FakeWorker.instances).toHaveLength(4)
      expect(FakeWorker.instances[3]!.posted.at(-1)).toMatchObject(outline)
    } finally {
      preview.destroy()
      index.destroy()
    }
  })

  it.each(["failed", "error"])("rebuilds the written IDE on the next query after %s", async (failure) => {
    const { preview, index } = await setupPreview()
    try {
      preview.setView("applied")
      await preview.query(outline)
      const ide = FakeWorker.instances[2]!
      if (failure === "failed") ide.onmessage?.({ data: { type: "failed", message: "failed" } } as MessageEvent<FromWorker>)
      else ide.onerror?.({ preventDefault: vi.fn(), message: "error" } as unknown as ErrorEvent)
      expect(ide.terminate).toHaveBeenCalledOnce()
      await preview.query(outline)
      const replacement = FakeWorker.instances[3]!
      expect(replacement.files.get("main.typ")).toBe("Written text")
      expect(replacement.posted.at(-1)).toMatchObject({ ...outline, compileId: preview.layout })
    } finally {
      preview.destroy()
      index.destroy()
    }
  })

  it("waits for a queued valid edit and exports the latest revision, never the old one", async () => {
    const pane = stubDom()
    const { Preview } = await import("./preview")
    const doc = new LoroDoc()
    const id = createTextFile(doc, "main.typ", "rev1")
    const index = new FileIndex(doc)
    const preview = new Preview(pane, index, "p1", {
      problems: () => {},
      failed: () => {},
      loading: () => {},
      pages: () => {},
    })
    const worker = FakeWorker.instances[0]!
    worker.holdCompiles = true

    // Start compile 1 for rev1, then immediately edit to rev2 before compile 1 finishes.
    preview.changed()
    const text = index.get(id)!.text!
    text.delete(0, text.length)
    text.insert(0, "rev2")
    doc.commit()
    preview.changed()

    const pdfPromise = preview.pdf()
    // Finish compile 1 (rev1) -> feed queues compile 2 (rev2).
    worker.flushCompiles()
    await new Promise((r) => setTimeout(r, 0))
    // Finish compile 2 (rev2) -> pdf() exports rev2.
    worker.flushCompiles()

    const bytes = await pdfPromise
    expect(new TextDecoder().decode(bytes)).toBe("PDF:rev2")
    preview.destroy()
    index.destroy()
  })

  it.each([false, true])("says it shows older pages only while it does, and leaves it to the desk around it (%s)", async (inDesk) => {
    const said: { textContent: string; hidden: boolean }[] = []
    const pane = Object.assign(stubDom(), { append: (node: (typeof said)[number]) => said.push(node), closest: () => (inDesk ? {} : null) })
    const { Preview } = await import("./preview")
    const doc = new LoroDoc()
    const id = createTextFile(doc, "main.typ", "good")
    const index = new FileIndex(doc)
    const preview = new Preview(pane as unknown as HTMLElement, index, "p1", { problems: vi.fn(), failed: vi.fn(), loading: vi.fn(), pages: vi.fn() })
    const [label] = said
    expect(label).toMatchObject({ textContent: "", hidden: true })
    await preview.pdf()
    expect(label).toMatchObject({ textContent: "", hidden: true })
    index.get(id)!.text!.insert(0, "#broken(")
    doc.commit()
    preview.changed()
    await expect(preview.pdf()).rejects.toThrow(/errors/i)
    expect(label).toMatchObject(inDesk ? { textContent: "", hidden: true } : { textContent: "Showing the last version without errors.", hidden: false })
    preview.destroy()
    index.destroy()
  })

  it("rejects with an error after a compile failure instead of returning the previous good PDF", async () => {
    const pane = stubDom()
    const { Preview } = await import("./preview")
    const doc = new LoroDoc()
    const id = createTextFile(doc, "main.typ", "good")
    const index = new FileIndex(doc)
    const preview = new Preview(pane, index, "p1", {
      problems: () => {},
      failed: () => {},
      loading: () => {},
      pages: () => {},
    })

    // First compile succeeds and produces a valid PDF.
    preview.changed()
    const goodBytes = await preview.pdf()
    expect(new TextDecoder().decode(goodBytes)).toBe("PDF:good")

    // Edit introduces a compile error.
    const text = index.get(id)!.text!
    text.delete(0, text.length)
    text.insert(0, "#broken(")
    doc.commit()
    preview.changed()

    // Requesting PDF must reject rather than returning the stale "good" PDF.
    await expect(preview.pdf()).rejects.toThrow(/errors/i)
    preview.destroy()
    index.destroy()
  })

  it("computes crisp scale without subtracting 32px, uses actual page width, and allows up to 6x on HiDPI", async () => {
    const pane = stubDom({ clientWidth: 595, dpr: 2 })
    const { Preview } = await import("./preview")
    const doc = new LoroDoc()
    createTextFile(doc, "main.typ", "hello")
    const index = new FileIndex(doc)
    const preview = new Preview(pane, index, "p1", { problems: () => {}, failed: () => {}, loading: () => {}, pages: () => {} })
    await preview.pdf()
    const worker = FakeWorker.instances[0]!
    const compileMsg = worker.posted.find((m) => m.type === "compile")
    // 595px / 595pt * dpr 2 = 2.0 (previously (595 - 32)/595 * 2 = 1.89)
    expect(compileMsg).toMatchObject({ type: "compile", scale: 2 })

    // Mark page 0 visible and simulate high-zoom page width (3x of 595 = 1785px at dpr 2 -> 6.0 cap)
    pane.triggerIntersect(0, true)
    ;(pane.pages[0] as { clientWidth: number }).clientWidth = 1785
    preview.setZoom(3)
    await new Promise((r) => setTimeout(r, 150))
    const renders = worker.posted.filter((m) => m.type === "render")
    expect(renders.at(-1)).toMatchObject({ type: "render", index: 0, scale: 6 })

    // Minimum scale is clamped to 0.5
    ;(pane.pages[0] as { clientWidth: number }).clientWidth = 50
    preview.setZoom(0.1)
    await new Promise((r) => setTimeout(r, 150))
    const lowRenders = worker.posted.filter((m) => m.type === "render")
    expect(lowRenders.at(-1)).toMatchObject({ type: "render", index: 0, scale: 0.5 })

    preview.destroy()
    index.destroy()
  })

  it("re-renders on ResizeObserver when width goes from 0 to non-zero or changes by >= 4px, and debounces setZoom renders", async () => {
    const desk = { tag: "desk" }
    const pane = stubDom({ clientWidth: 0, dpr: 1, desk: null }) as ReturnType<typeof stubDom> & { setDesk: (d: object | null) => void }
    const { Preview } = await import("./preview")
    const doc = new LoroDoc()
    createTextFile(doc, "main.typ", "hello")
    const index = new FileIndex(doc)
    const preview = new Preview(pane, index, "p1", { problems: () => {}, failed: () => {}, loading: () => {}, pages: () => {} })
    await preview.pdf()
    const worker = FakeWorker.instances[0]!
    pane.triggerIntersect(0, true)

    // Attach to [data-desk] and give it a real width: observer rebinds to desk root and settles a render.
    const beforeAttach = worker.posted.filter((m) => m.type === "render").length
    pane.setDesk(desk)
    ;(pane as unknown as { clientWidth: number }).clientWidth = 595
    ;(pane.pages[0] as { clientWidth: number }).clientWidth = 595
    pane.triggerResize()
    expect(pane.observerRoots.at(-1)).toBe(desk)
    await new Promise((r) => setTimeout(r, 180))
    const afterAttach = worker.posted.filter((m) => m.type === "render").length
    expect(afterAttach).toBe(beforeAttach + 1)

    // Small 2px change (< 4px) does not re-render; 6px change (>= 4px) does.
    ;(pane as unknown as { clientWidth: number }).clientWidth = 597
    pane.triggerResize()
    await new Promise((r) => setTimeout(r, 180))
    expect(worker.posted.filter((m) => m.type === "render").length).toBe(afterAttach)

    ;(pane as unknown as { clientWidth: number }).clientWidth = 603
    ;(pane.pages[0] as { clientWidth: number }).clientWidth = 603
    pane.triggerResize()
    await new Promise((r) => setTimeout(r, 180))
    expect(worker.posted.filter((m) => m.type === "render").length).toBe(afterAttach + 1)

    // Rapid zoom calls immediately update CSS width and debounce to a single render message.
    const beforeZoom = worker.posted.filter((m) => m.type === "render").length
    ;(pane.pages[0] as { clientWidth: number }).clientWidth = 0
    preview.setZoom(1.2)
    preview.setZoom(1.5)
    preview.setZoom(2.0)
    expect((pane.pages[0] as { style: Record<string, string> }).style.width).toBe("200%")
    expect(worker.posted.filter((m) => m.type === "render").length).toBe(beforeZoom)
    await new Promise((r) => setTimeout(r, 150))
    const afterZoom = worker.posted.filter((m) => m.type === "render")
    expect(afterZoom.length).toBe(beforeZoom + 1)
    expect(afterZoom.at(-1)).toMatchObject({ type: "render", index: 0, scale: (603 * 2) / 595 })

    preview.destroy()
    index.destroy()
  })
})
