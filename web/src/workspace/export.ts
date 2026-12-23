import { Effect } from "effect"
import { call, fetchOk } from "../api/client"
import type { View } from "../api/api.gen"
import { CompilerBridge } from "../compiler/bridge"
import { allSuggestions, listThreads, projectTextInView, toProjectedOffset } from "../sync/review"
import type { ProjectSession } from "../sync/session"
import type { ExportFormat } from "./prefs"

export interface ExportOptions {
  format: ExportFormat
  view?: View
  history?: boolean
  open?: boolean
  resolved?: boolean
  edits?: boolean
  annotations?: boolean
  name?: (id: string) => string
}
export function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  try {
    const link = document.createElement("a")
    link.href = url
    link.download = name.replace(/[/\\]/g, "-")
    link.click()
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60000)
  }
}
function saved(s: ProjectSession, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    let off = () => {}
    const cancel = () => {
      off()
      reject(Error("Export cancelled"))
    }
    signal.addEventListener("abort", cancel, { once: true })
    off = s.sync.subscribe((status) => {
      if (status.link.kind === "ended" || status.demoted || status.changes === "saved") {
        queueMicrotask(() => {
          off()
          signal.removeEventListener("abort", cancel)
        })
        if (status.changes === "saved") resolve()
        else reject(Error("Changes could not be saved."))
      }
    })
  })
}
function slug(name: string) {
  return (
    name
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-|-$/g, "")
      .toLowerCase() || "nisaba"
  )
}
/** The name of the file an export makes, which the dialog shows before it is made. */
export function exportName(project: string, entry: string, format: ExportFormat) {
  if (format === "archive") return slug(project) + ".zip"
  const folder = entry
    .replace(/(?:^|\/)manuscript\/main\.typ$/i, "")
    .split("/")
    .at(-1)
  return (
    slug(!folder || folder === "main.typ" ? project : folder.replace(/\.typ$/i, "")) +
    { pdf: "", "pdf-a": "-pdfa", annotated: "-comments", reviewed: "-reviewed" }[format] +
    ".pdf"
  )
}
export async function exportProject(s: ProjectSession, entry: string, view: View, o: ExportOptions, signal: AbortSignal) {
  const project = s.project.id
  await saved(s, signal)
  signal.throwIfAborted()
  if (o.format === "archive") {
    const blob = await Effect.runPromise(call("project_archive", { params: { project }, query: { history: o.history ?? false }, signal }))
    const name = exportName(s.project.name, entry, o.format)
    download(blob, name)
    return name
  }
  const review = o.format === "annotated" || o.format === "reviewed"
  const selected = o.view ?? (review ? "written" : view)
  // Everything mutable is read before the first asset request.
  const files = s.index.list()
  const snapshot = files.map((f) => ({ path: f.path, hash: f.hash, text: f.text ? projectTextInView(f.text, selected).text : undefined }))
  const author = o.name ?? ((id: string) => id)
  function anchor(fileId: string, start: number, end: number) {
    const p = s.index.project(fileId, selected)
    return {
      path: s.index.get(fileId)?.path ?? "",
      start_utf16: p ? toProjectedOffset(p, start) : 0,
      end_utf16: p ? toProjectedOffset(p, end) : 0,
    }
  }
  const comments = review
    ? listThreads(s.sync.doc, files)
        .filter((t) => (t.resolved ? o.resolved : o.open !== false))
        .map((t) => ({
          id: t.id,
          ...anchor(t.fileId, t.start, t.end),
          quote: t.quote,
          resolved: t.resolved,
          author: author(t.messages[0]?.author ?? ""),
          messages: t.messages.map((m) => ({ author: author(m.author), time_iso: new Date(m.time).toISOString(), body: m.body })),
        }))
    : []
  const suggestions =
    o.format === "reviewed" && o.edits !== false
      ? allSuggestions(files).map((t) => ({
          id: t.id,
          kind: t.kind,
          ...anchor(t.fileId, t.from, t.to),
          author: author(t.author),
          text: t.text,
        }))
      : []
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(60000)])
  let worker!: CompilerBridge
  const compiled = new Promise<void>((resolve, reject) => {
    worker = new CompilerBridge((m) => {
      if (m.type === "page") m.bitmap.close()
      if (m.type === "failed") reject(Error(m.message))
      if (m.type === "layout" && !m.ok)
        reject(Error(m.problems.find((p) => p.severity === "error")?.message ?? m.problems[0]?.message ?? "Compilation failed"))
      if (m.type === "done") resolve()
    }, entry)
    deadline.addEventListener("abort", () => reject(deadline.reason), { once: true })
  })
  // Worker initialization may fail before the asset fetches complete.
  void compiled.catch(() => {})
  try {
    for (const { path, hash, text } of snapshot) {
      if (text !== undefined) worker.postMessage({ type: "text", path, text })
      else if (hash) {
        const response = await fetchOk(`/api/projects/${encodeURIComponent(project)}/assets/${encodeURIComponent(hash)}`, deadline)
        worker.postMessage({ type: "bytes", path, bytes: new Uint8Array(await response.arrayBuffer()) })
      }
    }
    worker.postMessage({ type: "compile", id: 1, visible: [-1], scale: 1 })
    await compiled
    async function ordered<T extends { path: string; start_utf16: number; end_utf16: number }>(items: T[]) {
      const rows = await Promise.all(
        items.map(async (item) => {
          const [r] =
            item.end_utf16 > item.start_utf16
              ? await worker.query({ type: "range-rects", path: item.path, start: item.start_utf16, end: item.end_utf16 }, deadline)
              : []
          return { item, page: r?.page ?? Infinity, x: r?.x ?? 0, y: r?.y ?? 0 }
        }),
      )
      return JSON.stringify(rows.sort((a, b) => a.page - b.page || a.y - b.y || a.x - b.x).map((r) => r.item))
    }
    const bytes = await worker.query(
      o.format === "reviewed"
        ? {
            type: "pdf-rendered-review",
            comments: await ordered(comments),
            suggestions: await ordered(suggestions),
            annotations: o.annotations ?? true,
          }
        : o.format === "annotated"
          ? { type: "pdf-annotated", comments: await ordered(comments) }
          : { type: "pdf-plain", archival: o.format === "pdf-a" },
      deadline,
    )
    const name = exportName(s.project.name, entry, o.format)
    download(new Blob([bytes.slice()], { type: "application/pdf" }), name)
    return name
  } finally {
    worker.terminate()
  }
}
