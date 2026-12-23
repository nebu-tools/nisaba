/** The file tree as rows, and what the keyboard does on them. Pure. */
import { buildTree, type ProjectFile, type TreeNode } from "../../sync/files"
import type { Incoming } from "../shared/files"

export interface Row {
  readonly path: string
  readonly name: string
  readonly level: number
  readonly size: number
  readonly pos: number
  /** Set for a file. */
  readonly id: string | undefined
  readonly text: boolean
  readonly open: boolean | undefined
  readonly conflict: boolean
}
interface File {
  readonly id: string
  readonly path: string
  readonly text: boolean
}
export function rowsOf(files: readonly File[], closed: ReadonlySet<string>): Row[] {
  const text = new Map(files.map((f) => [f.id, f.text]))
  const out: Row[] = []
  const walk = (nodes: readonly TreeNode[], level: number) =>
    nodes.forEach((n, i) => {
      const open = n.file ? undefined : !closed.has(n.path)
      out.push({
        path: n.path,
        name: n.name,
        level,
        size: nodes.length,
        pos: i + 1,
        id: n.file?.id,
        text: n.file ? (text.get(n.file.id) ?? false) : false,
        open,
        conflict: n.conflict ?? false,
      })
      if (open) walk(n.children, level + 1)
    })
  walk(buildTree(files.map(({ id, path }): ProjectFile => ({ id, path }))), 1)
  return out
}
/** A row is a file by its id, or a folder by its path: two files may share a path for a moment. */
export const keyOf = (r: Pick<Row, "id" | "path">) => r.id ?? r.path + "/"
export const folderOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "")
export const foldersOf = (paths: readonly string[]) =>
  [...new Set(paths.flatMap((p) => p.split("/").slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join("/"))))].sort((a, b) => a.localeCompare(b))
export const join = (folder: string, name: string) => (folder ? `${folder}/${name}` : name)

export type Move = { readonly to: string } | { readonly toggle: string } | undefined
/** Where an arrow, Home or End goes from a row. */
export function navigate(rows: readonly Row[], from: string, key: string): Move {
  const at = rows.findIndex((r) => keyOf(r) === from)
  const row = rows[at]
  const go = (r: Row | undefined): Move => r && { to: keyOf(r) }
  switch (key) {
    case "ArrowDown":
      return go(rows[at + 1])
    case "ArrowUp":
      return go(rows[at - 1])
    case "Home":
      return go(rows[0])
    case "End":
      return go(rows.at(-1))
    case "ArrowRight":
      if (row?.open === false) return { toggle: row.path }
      return row?.open ? go(rows[at + 1]) : undefined
    case "ArrowLeft":
      if (row?.open) return { toggle: row.path }
      return row && go(rows.slice(0, at).filter((r) => r.level === row.level - 1).at(-1))
  }
  return undefined
}
/** The next row whose name starts with what was typed. The same letter again goes on to the next one. */
export function typeahead(rows: readonly Row[], from: string, typed: string): string | undefined {
  const all = typed.toLowerCase()
  const same = [...all].every((c) => c === all[0])
  const word = same ? all[0]! : all
  const at = rows.findIndex((r) => keyOf(r) === from)
  const start = same ? at + 1 : Math.max(at, 0)
  const hit = [...rows.slice(start), ...rows.slice(0, start)].find((r) => r.name.toLowerCase().startsWith(word))
  return hit && keyOf(hit)
}
/** Where the focus goes when a row is gone: the next, else the one before. */
export function after(rows: readonly Row[], gone: string): string | undefined {
  const at = rows.findIndex((r) => keyOf(r) === gone)
  const row = rows[at]
  if (!row) return rows[0] && keyOf(rows[0])
  const inside = (r: Row) => row.open !== undefined && r.path.startsWith(row.path + "/")
  const next = rows.slice(at + 1).find((r) => !inside(r)) ?? rows[at - 1]
  return next && keyOf(next)
}

export type Clash = "replace" | "both" | "skip"
/** "figure.svg" next to another one becomes "figure 2.svg". */
export function freeName(path: string, taken: ReadonlySet<string>) {
  if (!taken.has(path)) return path
  const dot = path.lastIndexOf(".")
  const cut = dot > path.lastIndexOf("/") + 1 ? dot : path.length
  for (let n = 2; ; n++) {
    const next = `${path.slice(0, cut)} ${n}${path.slice(cut)}`
    if (!taken.has(next)) return next
  }
}
export interface UploadPlan {
  readonly files: readonly Incoming[]
  /** Files that make room for new ones. */
  readonly replace: readonly string[]
}
export const clashes = (incoming: readonly Incoming[], existing: readonly File[], folder: string) => {
  const taken = new Set(existing.map((f) => f.path))
  return incoming.map((f) => join(folder, f.path)).filter((p) => taken.has(p))
}
export function planUpload(incoming: readonly Incoming[], existing: readonly File[], folder: string, clash: Clash): UploadPlan {
  const byPath = new Map(existing.map((f) => [f.path, f.id]))
  const taken = new Set(byPath.keys())
  const files: Incoming[] = []
  const replace: string[] = []
  for (const f of incoming) {
    const path = join(folder, f.path)
    const old = byPath.get(path)
    if (old !== undefined && clash === "skip") continue
    if (old !== undefined && clash === "replace") replace.push(old)
    const to = clash === "both" ? freeName(path, taken) : path
    taken.add(to)
    files.push({ path: to, file: f.file })
  }
  return { files, replace }
}
/** The core reads a file's place from `webkitRelativePath`, as a folder upload gives it. */
export const placed = ({ path, file }: Incoming) =>
  Object.defineProperty(new File([file], path.split("/").at(-1)!, { type: file.type }), "webkitRelativePath", { value: path })
