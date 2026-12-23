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
import init, { JsLiveCompiler } from "../wasm-generated/nisaba_compile_wasm.js"
import wasmUrl from "../wasm-generated/nisaba_compile_wasm_bg.wasm?url"
import { answer } from "./wasm"
import { applyFile, enqueueWorkerMessage, fetchOk } from "./apply"
import type { Compiled, FromWorker, PreviewLocation, SourceLocation, TextRun, ToWorker } from "./protocol"
import { compileWithDeps, memoryPackageCache } from "./packages"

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
const packageCache = memoryPackageCache()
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
  enqueueWorkerMessage(queue, event.data)
  void drain()
}

async function drain(): Promise<void> {
  if (running || broken) return
  running = true
  try {
    const compiler = await ready
    while (queue.length > 0) {
      const msg = queue.shift()!
      switch (msg.type) {
        case "compile":
          await run(compiler, msg)
          break
        case "set-entry":
          compiler.set_entry(msg.path)
          break
        case "render":
          await render(compiler, shownId, msg.index, msg.scale)
          break
        case "text":
        case "bytes":
        case "remove":
          applyFile(compiler, msg)
          break
        case "pdf":
          pdf(compiler, msg.request, msg.compileId)
          break
        case "source-at":
          handleSourceAt(compiler, msg)
          break
        case "preview-at":
          handlePreviewAt(compiler, msg)
          break
        default: {
          const { request, compileId } = msg
          try {
            if (compileId !== shownId) throw Error("Stale layout")
            if (msg.type.startsWith("pdf-") && !lastCompileOk) throw Error(lastCompileError || "Compile failed")
            const value = answer(compiler, msg)
            post({ type: "answer", request, compileId, value }, value instanceof Uint8Array ? [value.buffer] : [])
          } catch (e) {
            post({ type: "answer", request, compileId, error: String(e) })
          }
        }
      }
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
  if (compileId !== undefined && lastCompileId !== compileId) {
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
}
