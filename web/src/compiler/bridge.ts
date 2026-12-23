import { Effect } from "effect"
import type { FromWorker, ToWorker, Query, Results } from "./protocol"

/** Each bridge represents a single worker generation. Closing it cancels all outstanding queries. */
export class CompilerBridge {
  private worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" })
  private sequence = 0
  private closed = false
  private pending = new Map<number, (reply: Extract<FromWorker, { type: "answer" }> | Error) => void>()
  revision = 0
  constructor(receive: (msg: FromWorker) => void, entry = "main.typ") {
    const fail = (message: string) => {
      if (this.closed) return
      this.terminate()
      receive({ type: "failed", message })
    }
    this.worker.onerror = (e) => {
      e.preventDefault()
      fail(e.message || "Compiler crashed")
    }
    this.worker.onmessageerror = () => fail("Unreadable compiler response")
    this.worker.onmessage = ({ data: m }: MessageEvent<FromWorker>) => {
      if (this.closed) {
        if (m.type === "page") m.bitmap.close()
        return
      }
      if (m.type === "answer") this.pending.get(m.request)?.(m)
      else if (m.type === "failed") fail(m.message)
      else receive(m)
    }
    this.postMessage({ type: "set-entry", path: entry })
  }
  postMessage(m: ToWorker) {
    if (this.closed) return
    if (m.type === "compile") this.revision = m.id
    this.worker.postMessage(m)
  }
  query<Q extends Query>(q: Q, signal?: AbortSignal): Promise<Results[Q["type"]]> {
    const request = ++this.sequence,
      compileId = this.revision
    return new Promise((resolve, reject) => {
      if (this.closed || signal?.aborted) return reject(Error("Cancelled"))
      const abort = () => this.pending.get(request)?.(Error("Cancelled"))
      const timer = setTimeout(() => this.pending.get(request)?.(Error("Compiler query timed out")), 30000)
      this.pending.set(request, (r) => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", abort)
        this.pending.delete(request)
        if (r instanceof Error) return reject(r)
        if (r.error || r.compileId !== compileId || compileId !== this.revision) return reject(Error(r.error || "Stale layout"))
        resolve(r.value as Results[Q["type"]])
      })
      signal?.addEventListener("abort", abort)
      this.postMessage({ ...q, request, compileId })
    })
  }
  effect<Q extends Query>(q: Q) {
    return Effect.tryPromise({ try: (signal) => this.query(q, signal), catch: (e) => (e instanceof Error ? e : Error(String(e))) })
  }
  terminate() {
    this.closed = true
    this.worker.terminate()
    for (const cancel of this.pending.values()) cancel(Error("Compiler closed"))
  }
}
