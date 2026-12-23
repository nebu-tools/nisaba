/** Finds the papers in a folder and gives each the shortest name that is its own. */
const SKIP_DIRS = new Set([".git", "node_modules", "target", "dist", "build", ".typst-cache", "__MACOSX", ".venv", "__pycache__"])
const SKIP_FILES = new Set([".DS_Store", "Thumbs.db"])
const PLAIN = new Set(["manuscript", "paper", "src"])

export const skipped = (path: string) => {
  const parts = path.split("/")
  return SKIP_FILES.has(parts.at(-1)!) || parts.slice(0, -1).some((p) => SKIP_DIRS.has(p))
}

/** Every `.typ` file, papers first: `a folder with manuscript/main.typ`, `main.typ`, other `main.typ`, then the rest. */
export function rankManuscripts(paths: readonly string[]) {
  const rank = (p: string) =>
    /(^|\/)manuscript\/main\.typ$/i.test(p) ? 0 : /^main\.typ$/i.test(p) ? 1 : /\/main\.typ$/i.test(p) ? 2 : 3
  return paths
    .filter((p) => /\.typ$/i.test(p))
    .map((path) => ({ path, rank: rank(path) }))
    .sort((a, b) => a.rank - b.rank || a.path.localeCompare(b.path))
}
export const isManuscript = (path: string) => /(^|\/)main\.typ$/i.test(path)

/** Folder names that tell the papers apart, never several rows of `main.typ`. */
export function manuscriptLabels(paths: readonly string[]): Map<string, string> {
  const parts = new Map(
    paths.map((path): [string, string[]] => {
      const all = path.split("/")
      const file = all.pop()!
      const folders = all.filter((p) => !PLAIN.has(p.toLowerCase()))
      if (!isManuscript(path)) return [path, [...folders, file]]
      return [path, folders.length ? folders : [file]]
    }),
  )
  const label = new Map<string, string>()
  for (const [path, own] of parts) {
    let n = 1
    const tail = (p: readonly string[]) => p.slice(-n).join("/")
    while (n < own.length && [...parts].some(([other, p]) => other !== path && tail(p) === tail(own))) n++
    const clash = [...parts].some(([other, p]) => other !== path && tail(p) === tail(own))
    label.set(path, clash ? path : tail(own))
  }
  return label
}

/** The dropped folder itself is the project root, so its name comes off every path. */
export function stripRoot(paths: readonly string[]) {
  const root = paths[0]?.split("/")[0]
  const shared = root && paths.every((p) => p.startsWith(root + "/"))
  return { name: shared ? root : undefined, strip: (p: string) => (shared ? p.slice(root.length + 1) : p) }
}
