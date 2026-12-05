import { LoroDoc } from "loro-crdt/nodejs"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createTextFile, FileIndex } from "../sync/files"
import type { FromWorker, ToWorker } from "./messages"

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

  terminate(): void {}

  private emit(data: FromWorker): void {
    this.onmessage?.({ data } as MessageEvent<FromWorker>)
  }
}

describe("Preview.pdf() revision consistency", () => {
  afterEach(() => {
    FakeWorker.instances = []
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function stubDom(): HTMLElement {
    vi.stubGlobal("Worker", FakeWorker)
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    )
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(): void {}
        disconnect(): void {}
      },
    )
    vi.stubGlobal("devicePixelRatio", 1)
    vi.stubGlobal("requestAnimationFrame", (fn: () => void) => setTimeout(fn, 0))
    vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {} })
    const makeEl = () => ({
      className: "",
      textContent: "",
      hidden: false,
      dataset: {} as Record<string, string>,
      style: {} as Record<string, string>,
      clientWidth: 600,
      classList: { toggle: () => {} },
      setAttribute: () => {},
      append: () => {},
      remove: () => {},
      querySelector: () => null,
    })
    vi.stubGlobal("document", { createElement: makeEl })
    return makeEl() as unknown as HTMLElement
  }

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
})
