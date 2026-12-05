/**
 * The preview worker: one long-lived Typst compiler per project.
 *
 * The page sends only files that changed. After each compile the worker
 * compares page fingerprints with the previous compile and renders only the
 * pages that changed, the visible ones first. Pages that changed off screen
 * are rendered when the page asks for them.
 *
 * Fonts are separate files. The compiler starts with only their catalogue;
 * when a compile asks for a font it does not have, the worker fetches that
 * file and compiles again. The browser caches font files for a year.
 *
 * Pages are rasterised here and sent as ImageBitmaps, which cost the main
 * thread almost nothing to draw.
 *
 * The worker does not retry. When it cannot start, a font does not load or
 * the compiler throws, it says `failed` and the page replaces it with a fresh
 * worker (see feed.ts).
 */
import init, {
  JsLiveCompiler,
  extract_bib_entries,
  import_references,
  references_to_hayagriva,
} from "../wasm-generated/nisaba_compile_wasm.js"
import wasmUrl from "../wasm-generated/nisaba_compile_wasm_bg.wasm?url"
import type { BibEntry, ImportPreview } from "../sync/references"
import { applyFile, fetchOk } from "./apply"
import type { Compiled, FromWorker, PreviewLocation, SourceLocation, TextRun, ToWorker } from "./messages"
import { compileWithDeps, openPackageCache } from "./packages"

interface FontEntry {
  file: string
}

/** The compiler's module, passed through so the page can show how much has arrived. */
async function compilerModule(): Promise<Response> {
  const response = await fetchOk(wasmUrl)
  if (!response.body) return response
  let received = 0
  let reported = 0
  const counted = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.length
        if (received - reported >= 1 << 20) {
          reported = received
          post({ type: "loading", received })
        }
        controller.enqueue(chunk)
      },
    }),
  )
  return new Response(counted, { headers: { "content-type": "application/wasm" } })
}

let catalogue: FontEntry[] = []
const packageCache = openPackageCache()
const ready: Promise<JsLiveCompiler> = (async () => {
  const [, fonts] = await Promise.all([init({ module_or_path: compilerModule() }), fetchOk("/fonts/fonts.json").then((r) => r.text())])
  catalogue = JSON.parse(fonts) as FontEntry[]
  return new JsLiveCompiler("main.typ", fonts)
})()
let shown: string[] = []
let shownSizes: [number, number][] = []
/** The compile whose layout `shown` is. */
let shownId = 0
let lastCompileId = 0
let lastCompileOk = false
let lastCompileError = ""
let queue: ToWorker[] = []
let running = false
let broken = false

const post = (msg: FromWorker, transfer: Transferable[] = []): void => self.postMessage(msg, { transfer })

self.onmessage = (event: MessageEvent<ToWorker>) => {
  queue.push(event.data)
  void drain()
}

async function drain(): Promise<void> {
  if (running || broken) return
  running = true
  try {
    const compiler = await ready
    while (queue.length > 0) {
      // Apply every pending write, then compile once for the newest request.
      const batch = queue
      queue = []
      let compile: Extract<ToWorker, { type: "compile" }> | undefined
      const pdfRequests: Extract<ToWorker, { type: "pdf" }>[] = []
      const importRequests: Extract<ToWorker, { type: "import-refs" }>[] = []
      const bibRequests: Extract<ToWorker, { type: "extract-bib" }>[] = []
      const sourceAtRequests: Extract<ToWorker, { type: "source-at" }>[] = []
      const previewAtRequests: Extract<ToWorker, { type: "preview-at" }>[] = []
      for (const msg of batch) {
        if (msg.type === "compile") compile = msg
        else if (msg.type === "render") await render(compiler, shownId, msg.index, msg.scale)
        else if (msg.type === "pdf") pdfRequests.push(msg)
        else if (msg.type === "import-refs") importRequests.push(msg)
        else if (msg.type === "extract-bib") bibRequests.push(msg)
        else if (msg.type === "source-at") sourceAtRequests.push(msg)
        else if (msg.type === "preview-at") previewAtRequests.push(msg)
        else if (msg.type === "references") {
          const yml = references_to_hayagriva(msg.entriesJson)
          if (yml.length > 0) compiler.write_text("references.yml", yml)
          else compiler.remove("references.yml")
        } else applyFile(compiler, msg)
      }
      for (const req of importRequests) handleImportRefs(req)
      for (const req of bibRequests) handleExtractBib(req)
      if (compile) await run(compiler, compile)
      for (const req of pdfRequests) pdf(compiler, req.request, req.compileId)
      for (const req of sourceAtRequests) handleSourceAt(compiler, req)
      for (const req of previewAtRequests) handlePreviewAt(compiler, req)
    }
  } catch (error) {
    broken = true
    post({ type: "failed", message: error instanceof Error ? error.message : String(error) })
  } finally {
    running = false
  }
}

/** Compiles until every catalogue font and available package the document asks for is loaded. */
function resolveDeps(compiler: JsLiveCompiler): Promise<Compiled> {
  return compileWithDeps(compiler, {
    catalogue,
    cache: packageCache,
    fetchFont: async (file) => new Uint8Array(await (await fetchOk(`/fonts/${file}`)).arrayBuffer()),
    fetchPackage: async (url) => {
      const response = await fetch(url, { credentials: "same-origin" })
      if (!response.ok) return undefined
      return new Uint8Array(await response.arrayBuffer())
    },
  })
}

async function render(compiler: JsLiveCompiler, id: number, index: number, scale: number): Promise<void> {
  const raw = compiler.page_rgba(index, scale)
  if (!raw) return
  const view = new DataView(raw.buffer, raw.byteOffset, 8)
  const width = view.getUint32(0, true)
  const height = view.getUint32(4, true)
  const pixels = new Uint8ClampedArray(raw.buffer as ArrayBuffer, raw.byteOffset + 8, width * height * 4)
  const bitmap = await createImageBitmap(new ImageData(pixels, width, height))
  const runs = JSON.parse(compiler.page_text(index)) as TextRun[]
  const pageSize: [number, number] = shownSizes[index] ?? [595, 842]
  post({ type: "page", id, index, bitmap, runs, pageSize }, [bitmap])
}

let reported = 0
/** Tells the page which files this worker has loaded, when there are new ones. */
function reportFetched(): void {
  const entries = performance.getEntriesByType("resource")
  if (entries.length === reported) return
  reported = entries.length
  post({ type: "fetched", paths: entries.map((e) => new URL(e.name).pathname).filter((p) => p.startsWith("/assets/") || p.startsWith("/fonts/")) })
}

function handleImportRefs(req: Extract<ToWorker, { type: "import-refs" }>): void {
  try {
    const json = import_references(req.bytes, req.format, req.existingJson)
    const preview = JSON.parse(json) as ImportPreview
    post({ type: "import-refs", request: req.request, preview })
  } catch (error) {
    post({ type: "import-refs", request: req.request, error: error instanceof Error ? error.message : String(error) })
  }
}

function handleExtractBib(req: Extract<ToWorker, { type: "extract-bib" }>): void {
  try {
    const json = extract_bib_entries(req.text)
    const entries = JSON.parse(json) as BibEntry[]
    post({ type: "extract-bib", request: req.request, entries })
  } catch (error) {
    post({ type: "extract-bib", request: req.request, error: error instanceof Error ? error.message : String(error) })
  }
}

function handleSourceAt(compiler: JsLiveCompiler, req: Extract<ToWorker, { type: "source-at" }>): void {
  if (req.compileId !== shownId) {
    post({ type: "source-at", request: req.request })
    return
  }
  try {
    const json = compiler.source_at(req.index, req.x, req.y)
    const location = json ? (JSON.parse(json) as SourceLocation) : undefined
    post({ type: "source-at", request: req.request, ...(location ? { location } : {}) })
  } catch {
    post({ type: "source-at", request: req.request })
  }
}

function handlePreviewAt(compiler: JsLiveCompiler, req: Extract<ToWorker, { type: "preview-at" }>): void {
  if (req.compileId !== shownId) {
    post({ type: "preview-at", request: req.request, locations: [] })
    return
  }
  try {
    const json = compiler.preview_at(req.path, req.offset)
    const locations = JSON.parse(json) as PreviewLocation[]
    post({ type: "preview-at", request: req.request, locations })
  } catch {
    post({ type: "preview-at", request: req.request, locations: [] })
  }
}

function pdf(compiler: JsLiveCompiler, request: number, compileId?: number): void {
  if (compileId !== undefined && lastCompileId < compileId) {
    post({ type: "pdf", request, error: "The document is still compiling; try again." })
    return
  }
  if (!lastCompileOk) {
    post({ type: "pdf", request, error: lastCompileError || "The document has errors, so there is no PDF." })
    return
  }
  try {
    const bytes = compiler.pdf(false)
    post({ type: "pdf", request, bytes }, [bytes.buffer])
  } catch (error) {
    post({ type: "pdf", request, error: error instanceof Error ? error.message : String(error) })
  }
}

async function run(compiler: JsLiveCompiler, msg: Extract<ToWorker, { type: "compile" }>): Promise<void> {
  const t0 = performance.now()
  const result = await resolveDeps(compiler)
  const compileMs = performance.now() - t0
  lastCompileId = msg.id
  lastCompileOk = result.ok
  lastCompileError = result.problems.find((p) => p.severity === "error")?.message ?? ""
  const changed = result.pages.flatMap((fp, i) => (fp === shown[i] ? [] : [i]))
  shown = result.pages
  shownSizes = result.sizes
  shownId = msg.id
  post({ type: "layout", id: msg.id, ...result, changed })
  const visible = new Set(msg.visible)
  const t1 = performance.now()
  let rendered = 0
  for (const i of changed) {
    if (visible.has(i) || (visible.size === 0 && i < 3)) {
      await render(compiler, msg.id, i, msg.scale)
      rendered++
    }
  }
  post({
    type: "done",
    id: msg.id,
    compileMs,
    renderMs: performance.now() - t1,
    rendered,
    changed: changed.length,
    hasMissingDeps: (result.missing_packages ?? []).length > 0,
  })
  reportFetched()
}
