/**
 * How a project lives in its Loro document, and every change the file tree
 * makes to it.
 *
 * The root `files` map is keyed by a random file id. Each entry is a map
 * with a `path` and either a `text` container or the `hash` of an asset.
 * Folders do not exist on their own: a folder is a common start of paths.
 *
 * `FileIndex` reads the document once and then follows its events, so a
 * keystroke costs one text read of the file it changed and nothing for the
 * others. The preview, the search and the outline all read through it.
 */
import { LoroMap, LoroText, type ContainerID, type LoroDoc, type LoroEventBatch } from "loro-crdt"
import { LIMITS, type View } from "../api/api.gen"
import { listSuggestions, projectTextInView, type ProjectedText, type SuggestionSpan } from "./review"

export interface ProjectFile {
  id: string
  path: string
  text?: LoroText
  hash?: string
}

/** The commit origin of file tree changes. The editor's undo leaves them alone. */
export const TREE_ORIGIN = "tree"

/** Every file of the project, sorted by path, then by id. */
export function projectFiles(doc: LoroDoc): ProjectFile[] {
  const files = doc.getMap("files")
  const out: ProjectFile[] = []
  for (const id of files.keys()) {
    const entry = files.get(id) as LoroMap | undefined
    if (!entry || typeof entry.get !== "function") continue
    const path = entry.get("path")
    if (typeof path !== "string") continue
    const text = entry.get("text") as LoroText | undefined
    const hash = entry.get("hash") as string | undefined
    out.push({ id, path, ...(text ? { text } : {}), ...(typeof hash === "string" ? { hash } : {}) })
  }
  return out.sort((a, b) => (a.path === b.path ? a.id.localeCompare(b.id) : a.path < b.path ? -1 : 1))
}

/** Why `path` cannot name a file, or undefined when it can. The server makes the same checks. */
export function pathProblem(path: string): string | undefined {
  if (path.length === 0) return "Give the file a name."
  if (new TextEncoder().encode(path).length > LIMITS.pathMaxBytes) return `A path has at most ${LIMITS.pathMaxBytes} bytes.`
  if (path.startsWith("/")) return "A path is relative to the project and does not start with /."
  if (path.includes("\\")) return "Use / between folders, not \\."
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) return "A path cannot hold control characters."
  for (const part of path.split("/")) {
    if (part === "") return "A path cannot have an empty part or end with /."
    if (part === "." || part === "..") return "A path cannot have a part named . or .."
  }
  return undefined
}

/** File name endings that are edited as text. Anything else is uploaded as an asset. */
const TEXT_ENDINGS = [
  "typ",
  "bib",
  "yml",
  "yaml",
  "toml",
  "json",
  "csv",
  "txt",
  "md",
  "tex",
  "cls",
  "sty",
  "xml",
  "html",
  "css",
  "js",
  "ts",
  "py",
  "r",
  "sh",
]

export function isTextPath(path: string): boolean {
  const dot = path.lastIndexOf(".")
  return dot >= 0 && TEXT_ENDINGS.includes(path.slice(dot + 1).toLowerCase())
}

const randomId = (): string => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("")

function commit(doc: LoroDoc): void {
  doc.commit({ origin: TREE_ORIGIN })
}

/** Adds a text file and returns its id. */
export function createTextFile(doc: LoroDoc, path: string, text = ""): string {
  const id = randomId()
  const entry = doc.getMap("files").setContainer(id, new LoroMap())
  entry.set("path", path)
  const body = entry.setContainer("text", new LoroText())
  if (text) body.insert(0, text)
  commit(doc)
  return id
}

/** Gives the file `id` a new path. A rename and a move are the same change. */
export function moveFile(doc: LoroDoc, id: string, path: string): void {
  const entry = doc.getMap("files").get(id) as LoroMap | undefined
  if (!entry) return
  entry.set("path", path)
  commit(doc)
}

/** Moves every file under the folder `from` to the folder `to`, as one change. */
export function moveFolder(doc: LoroDoc, from: string, to: string): void {
  const files = doc.getMap("files")
  for (const file of projectFiles(doc)) {
    if (!file.path.startsWith(`${from}/`)) continue
    ;(files.get(file.id) as LoroMap).set("path", `${to}/${file.path.slice(from.length + 1)}`)
  }
  commit(doc)
}

/** Removes the files with these ids, as one change. */
export function deleteFiles(doc: LoroDoc, ids: string[]): void {
  const files = doc.getMap("files")
  for (const id of ids) files.delete(id)
  commit(doc)
}

/** One node of the tree the file panel shows. */
export interface TreeNode {
  /** The name of this part of the path. */
  name: string
  /** The whole path of the file or folder. */
  path: string
  /** Set for a file. */
  file?: ProjectFile
  /** Another file has the same path (DESIGN.md section 3). */
  conflict?: boolean
  children: TreeNode[]
}

/** The files as a tree: folders first, then files, each by name. */
export function buildTree(files: ProjectFile[]): TreeNode[] {
  const root: TreeNode = { name: "", path: "", children: [] }
  const count = new Map<string, number>()
  for (const file of files) count.set(file.path, (count.get(file.path) ?? 0) + 1)
  for (const file of files) {
    const parts = file.path.split("/")
    let node = root
    for (let i = 0; i < parts.length - 1; i++) {
      const path = parts.slice(0, i + 1).join("/")
      let next = node.children.find((c) => !c.file && c.path === path)
      if (!next) {
        next = { name: parts[i]!, path, children: [] }
        node.children.push(next)
      }
      node = next
    }
    node.children.push({
      name: parts[parts.length - 1]!,
      path: file.path,
      file,
      children: [],
      ...((count.get(file.path) ?? 0) > 1 ? { conflict: true } : {}),
    })
  }
  const sort = (node: TreeNode): void => {
    node.children.sort((a, b) => (!a.file === !b.file ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.file ? 1 : -1))
    node.children.forEach(sort)
  }
  sort(root)
  return root.children
}

/**
 * The files of a document, kept current from its events.
 *
 * `list()` is rebuilt only when a file is added, removed or moved. `read(id)`
 * gives a file's text as a string and reads the document again only after
 * that text changed. `rev(id)` counts those changes.
 */
export class FileIndex {
  private files: ProjectFile[] | undefined
  private readonly texts = new Map<
    string,
    {
      rev: number
      string: string | undefined
      views: Partial<Record<View, ProjectedText>>
      suggestions?: { path: string; spans: readonly SuggestionSpan[] } | undefined
    }
  >()
  private readonly byContainer = new Map<ContainerID, string>()
  private readonly unsubscribe: () => void
  private readonly listeners = new Set<(change: { tree: boolean; texts: string[]; threads?: boolean }) => void>()
  /** Changes not yet told to the listeners. */
  private pending: { tree: boolean; texts: Set<string>; threads: boolean } | undefined

  constructor(private readonly doc: LoroDoc) {
    this.unsubscribe = doc.subscribe((batch) => this.follow(batch))
  }

  destroy(): void {
    this.unsubscribe()
    this.listeners.clear()
  }

  /**
   * Calls `listener` after changes: whether the tree changed, the ids of
   * the texts that did, and whether comment threads changed.
   */
  subscribe(listener: (change: { tree: boolean; texts: string[]; threads?: boolean }) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private follow(batch: LoroEventBatch): void {
    let tree = false
    let threads = false
    const texts: string[] = []
    for (const event of batch.events) {
      const id = event.diff.type === "text" ? this.byContainer.get(event.target) : undefined
      if (id !== undefined) {
        const held = this.texts.get(id)
        if (held) {
          held.rev++
          held.string = undefined
          held.views = {}
          held.suggestions = undefined
        }
        texts.push(id)
        continue
      }
      if (event.path[0] === "threads" || event.target === "cid:root-threads:Map") {
        threads = true
        continue
      }
      tree = true
    }
    if (tree) {
      this.files = undefined
      this.list()
    }
    if (!this.pending) {
      this.pending = { tree: false, texts: new Set(), threads: false }
      queueMicrotask(() => {
        const change = this.pending!
        this.pending = undefined
        for (const listener of this.listeners) {
          listener({
            tree: change.tree,
            texts: [...change.texts],
            ...(change.threads ? { threads: true } : {}),
          })
        }
      })
    }
    this.pending.tree ||= tree
    this.pending.threads ||= threads
    for (const id of texts) this.pending.texts.add(id)
  }

  list(): ProjectFile[] {
    if (this.files) return this.files
    this.files = projectFiles(this.doc)
    const present = new Set<string>()
    this.byContainer.clear()
    for (const file of this.files) {
      if (!file.text) continue
      present.add(file.id)
      this.byContainer.set(file.text.id, file.id)
      if (!this.texts.has(file.id)) this.texts.set(file.id, { rev: 0, string: undefined, views: {} })
    }
    for (const id of this.texts.keys()) if (!present.has(id)) this.texts.delete(id)
    return this.files
  }

  get(id: string): ProjectFile | undefined {
    return this.list().find((f) => f.id === id)
  }

  /** The first file at `path`. */
  at(path: string): ProjectFile | undefined {
    return this.list().find((f) => f.path === path)
  }

  /** The text of file `id`, or undefined for an asset or a file that is gone. */
  read(id: string): string | undefined {
    const file = this.get(id)
    const held = this.texts.get(id)
    if (!file?.text || !held) return undefined
    held.string ??= file.text.toString()
    return held.string
  }

  /** The text of file `id` projected into `view`, cached until the text changes. */
  project(id: string, view: View): ProjectedText | undefined {
    const file = this.get(id)
    const held = this.texts.get(id)
    if (!file?.text || !held) return undefined
    let proj = held.views[view]
    if (!proj) {
      proj = projectTextInView(file.text, view)
      held.views[view] = proj
    }
    return proj
  }

  /** Every suggestion of the project, by file. A file is read again only after its text or path changed. */
  suggestions(): SuggestionSpan[] {
    return this.list().flatMap((file) => {
      const held = this.texts.get(file.id)
      if (!file.text || !held) return []
      if (held.suggestions?.path !== file.path)
        held.suggestions = { path: file.path, spans: listSuggestions(file.text, file.id, file.path) }
      return held.suggestions.spans
    })
  }

  rev(id: string): number {
    this.list()
    return this.texts.get(id)?.rev ?? 0
  }
}

export function entrypoints(files: readonly Pick<ProjectFile, "path">[]) {
  const rank = (p: string) => (p === "main.typ" ? 0 : /(^|\/)manuscript\/main\.typ$/i.test(p) ? 1 : /\/main\.typ$/i.test(p) ? 2 : 3)
  return files
    .map((f) => f.path)
    .filter((p) => /\.typ$/i.test(p))
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
}
export function validatePaths(paths: string[]) {
  const seen = new Set<string>()
  for (const path of paths) {
    const issue = pathProblem(path)
    if (issue) throw Error(issue)
    if (seen.has(path)) throw Error("A file already exists at " + path)
    seen.add(path)
  }
  for (const path of paths) {
    const parts = path.split("/")
    while (parts.pop() && parts.length) if (seen.has(parts.join("/"))) throw Error("A file blocks this folder.")
  }
}
export async function uploadFiles(
  doc: LoroDoc,
  files: Iterable<File>,
  asset: (path: string, file: File) => Promise<void>,
  folder = "",
  canWrite = () => true,
) {
  const batch = Array.from(files, (file) => ({ file, path: (folder ? folder + "/" : "") + (file.webkitRelativePath || file.name) }))
  validatePaths([...projectFiles(doc), ...batch].map((f) => f.path))
  for (const { file, path } of batch) {
    if (file.size > (isTextPath(path) ? LIMITS.documentBytes : LIMITS.assetBytes)) throw Error(path + " is too large.")
  }
  for (const { file, path } of batch) {
    const text = isTextPath(path) ? new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()) : undefined
    if (!canWrite()) throw Error("Editing is paused.")
    if (text !== undefined) createTextFile(doc, path, text)
    else await asset(path, file)
  }
}
