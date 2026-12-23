/** Applies a file message to a compiler; shared by the worker and its tests. */
import type { ToWorker } from "./protocol"

export type FileMessage = Extract<ToWorker, { type: "text" | "bytes" | "remove" }>

export interface FileCompiler {
  write_text(path: string, text: string): void
  write_bytes(path: string, bytes: Uint8Array): void
  remove(path: string): void
  add_font_file?(bytes: Uint8Array): number
}

const FONT_EXT = /\.(ttf|otf|ttc|otc)$/i

/** Whether a project file path is a font Typst can load (matching server export). */
export function isFontPath(path: string): boolean {
  return FONT_EXT.test(path)
}

export function applyFile(compiler: FileCompiler, msg: FileMessage): void {
  if (msg.type === "text") compiler.write_text(msg.path, msg.text)
  else if (msg.type === "bytes") compiler.write_bytes(msg.path, msg.bytes)
  else compiler.remove(msg.path)
}

/** Sets the compiler's date to the local calendar date (DESIGN.md section 8). */
export function setLocalToday(compiler: { set_today(year: number, month: number, day: number): void }, now = new Date()): void {
  compiler.set_today(now.getFullYear(), now.getMonth() + 1, now.getDate())
}

/** Milliseconds from `now` to just after the next local midnight, when
 * `datetime.today()` changes. */
export function untilMidnight(now = new Date()): number {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1)
  return next.getTime() - now.getTime()
}

/** Queues a worker message, coalescing duplicate queued `render` requests for the same page index. */
export function enqueueWorkerMessage(queue: ToWorker[], msg: ToWorker): void {
  if (msg.type === "render") {
    for (let i = queue.length - 1; i >= 0; i--) {
      const queued = queue[i]!
      if (queued.type === "compile" || queued.type === "set-entry") break
      if (queued.type === "render" && queued.index === msg.index) {
        queue[i] = msg
        return
      }
    }
  }
  queue.push(msg)
}

/** Fetches a URL and fails unless the server answers 200. */
export async function fetchOk(url: string, signal?: AbortSignal): Promise<Response> {
  const response = await fetch(url, signal ? { signal } : {})
  if (!response.ok) throw new Error(`${url} answered ${response.status}`)
  return response
}
