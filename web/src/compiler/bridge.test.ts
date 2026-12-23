import { afterEach, expect, it, vi } from "vitest"
import { CompilerBridge } from "./bridge"
import type { FromWorker, ToWorker } from "./protocol"

class TestWorker {
  static current: TestWorker
  posted: ToWorker[] = []
  onmessage!: (e: { data: FromWorker }) => void
  constructor() {
    TestWorker.current = this
  }
  postMessage(m: ToWorker) {
    this.posted.push(m)
  }
  terminate = vi.fn()
}
afterEach(() => vi.unstubAllGlobals())
it("discards replies after a newer compile and cancels outstanding queries on teardown", async () => {
  vi.stubGlobal("Worker", TestWorker)
  const bridge = new CompilerBridge(() => {}, "nested/main.typ")
  const worker = TestWorker.current
  expect(worker.posted[0]).toEqual({ type: "set-entry", path: "nested/main.typ" })
  bridge.postMessage({ type: "compile", id: 2, scale: 1, visible: [] })
  const blocks = bridge.query({ type: "reading-blocks" })
  bridge.postMessage({ type: "compile", id: 3, scale: 1, visible: [] })
  worker.onmessage({ data: { type: "answer", request: 1, compileId: 2, value: [] } })
  await expect(blocks).rejects.toThrow("Stale")
  const abort = new AbortController()
  const outline = bridge.query({ type: "ide-outline", path: "nested/main.typ" }, abort.signal)
  abort.abort()
  await expect(outline).rejects.toThrow("Cancelled")
  const pending = bridge.query({ type: "reading-blocks" })
  bridge.terminate()
  await expect(pending).rejects.toThrow("closed")
  const close = vi.fn()
  worker.onmessage({ data: { type: "page", id: 3, index: 0, runs: [], pageSize: [1, 1], bitmap: { close } as unknown as ImageBitmap } })
  expect(close).toHaveBeenCalledOnce()
})
