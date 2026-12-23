/** Files coming in from the desktop: picked, dropped, or a whole folder with its paths. */
import { Effect, Queue, Schema, Stream } from "effect"
import { Command, Subscription } from "effect/ui"
import type { ImportFile } from "../../api/api.gen"
import { isTextPath } from "../../sync/files"
import { isManuscript, rankManuscripts, skipped, stripRoot } from "./manuscripts"
import { opaque } from "./opaque"

export interface Incoming {
  readonly path: string
  readonly file: File
}
export const IncomingFiles = opaque<readonly Incoming[]>("IncomingFiles")

const pathOf = (file: File) => file.webkitRelativePath || file.name

const Pick = Command.make(
  "PickFiles",
  { args: { folder: Schema.Boolean, accept: Schema.String }, mode: "switch" },
  ({ folder, accept }) =>
    Effect.callback<readonly Incoming[]>((resume) => {
      const input = document.createElement("input")
      input.type = "file"
      input.multiple = true
      if (folder) input.webkitdirectory = true
      if (accept) input.accept = accept
      input.addEventListener("change", () => resume(Effect.succeed(Array.from(input.files ?? [], (file) => ({ path: pathOf(file), file })))))
      input.addEventListener("cancel", () => resume(Effect.succeed([])))
      input.click()
    }),
)
/** Opens the file chooser. An empty list means it was cancelled. */
export const pickFiles = <M>(f: (files: readonly Incoming[]) => M, o: { folder?: boolean; accept?: string } = {}) =>
  Pick.make({ folder: o.folder ?? false, accept: o.accept ?? "" }).pipe(Command.map(f))

async function walk(entry: FileSystemEntry, out: Incoming[]): Promise<void> {
  const path = entry.fullPath.replace(/^\//, "")
  if (entry.isFile) {
    const file = await new Promise<File>((done, fail) => (entry as FileSystemFileEntry).file(done, fail))
    out.push({ path, file })
  } else if (!skipped(path + "/x")) {
    const reader = (entry as FileSystemDirectoryEntry).createReader()
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((done, fail) => reader.readEntries(done, fail))
      if (!batch.length) return
      for (const e of batch) await walk(e, out)
    }
  }
}
export async function droppedFiles(data: DataTransfer): Promise<Incoming[]> {
  // The entries have to be taken before the first wait; the browser clears the list after the event.
  const entries = Array.from(data.items, (i) => i.webkitGetAsEntry()).filter((e): e is FileSystemEntry => !!e)
  const files = Array.from(data.files, (file) => ({ path: file.name, file }))
  if (!entries.length) return files
  const out: Incoming[] = []
  for (const e of entries) await walk(e, out)
  return out
}
/** Files dragged from the desktop over the window, and dropped anywhere on it. */
export const windowDrop = <A, B>(on: { hover: (over: boolean) => A; drop: (files: readonly Incoming[]) => B }) =>
  Subscription.make("window-drop", null, () =>
    Stream.callback<A | B>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const stop = new AbortController()
          const { signal } = stop
          let depth = 0
          const holdsFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files")
          const enter = (e: DragEvent) => {
            if (holdsFiles(e) && ++depth === 1) Queue.offerUnsafe(queue, on.hover(true))
          }
          const leave = (e: DragEvent) => {
            if (holdsFiles(e) && --depth === 0) Queue.offerUnsafe(queue, on.hover(false))
          }
          window.addEventListener("dragenter", enter, { signal })
          window.addEventListener("dragleave", leave, { signal })
          window.addEventListener("dragover", (e) => holdsFiles(e) && e.preventDefault(), { signal })
          window.addEventListener(
            "drop",
            (e) => {
              if (!holdsFiles(e)) return
              e.preventDefault()
              depth = 0
              Queue.offerUnsafe(queue, on.hover(false))
              void droppedFiles(e.dataTransfer!).then((files) => files.length && Queue.offerUnsafe(queue, on.drop(files)))
            },
            { signal },
          )
          return stop
        }),
        (stop) => Effect.sync(() => stop.abort()),
      ).pipe(Effect.andThen(Effect.never)),
    ),
  )

/** A folder as a new project: its files with their paths, what was left out, and the papers in it. */
export interface Folder {
  readonly name: string | undefined
  readonly files: readonly Incoming[]
  readonly skipped: number
  readonly size: number
  readonly manuscripts: readonly string[]
  readonly others: readonly string[]
}
/** The paths a Typst source reads with `import` or `include`, relative to the project. */
export function importedPaths(path: string, text: string): string[] {
  const folder = path.split("/").slice(0, -1)
  return Array.from(text.matchAll(/(?:import|include)\s*\(?\s*"([^"@]+)"/g), ([, target]) => {
    const out = target!.startsWith("/") ? [] : [...folder]
    for (const part of target!.split("/")) {
      if (part === "..") out.pop()
      else if (part && part !== ".") out.push(part)
    }
    return out.join("/")
  })
}
export async function readFolder(incoming: readonly Incoming[]): Promise<Folder> {
  const { name, strip } = stripRoot(incoming.map((f) => f.path))
  const all = incoming.map((f) => ({ path: strip(f.path), file: f.file }))
  const files = all.filter((f) => !skipped(f.path))
  const typ = files.filter((f) => /\.typ$/i.test(f.path))
  const imported = new Set((await Promise.all(typ.map(async (f) => importedPaths(f.path, await f.file.text())))).flat())
  const ranked = rankManuscripts(files.map((f) => f.path)).map((r) => r.path)
  const manuscripts = ranked.filter((p) => isManuscript(p) || !imported.has(p))
  return {
    name,
    files,
    skipped: all.length - files.length,
    size: files.reduce((n, f) => n + f.file.size, 0),
    manuscripts,
    others: ranked.filter((p) => !manuscripts.includes(p)),
  }
}
export async function toImport(files: readonly Incoming[]): Promise<ImportFile[]> {
  return Promise.all(
    files.map(async ({ path, file }) => {
      const data = new Uint8Array(await file.arrayBuffer())
      if (isTextPath(path)) {
        try {
          return { path, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(data) }
        } catch {
          /* Not UTF-8: it travels as bytes. */
        }
      }
      let binary = ""
      for (let i = 0; i < data.length; i += 0x8000) binary += String.fromCharCode(...data.subarray(i, i + 0x8000))
      return { path, base64: btoa(binary) }
    }),
  )
}
