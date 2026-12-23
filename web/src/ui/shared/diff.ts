/** A line difference for people: what stayed, what went, what came, with the changed words marked. */
export interface DiffLine {
  readonly kind: "same" | "del" | "ins"
  readonly before: number | undefined
  readonly after: number | undefined
  readonly text: string
}
const lines = (text: string) => {
  const out = text.replace(/\r\n/g, "\n").split("\n")
  if (out.at(-1) === "") out.pop()
  return out
}
const LIMIT = 4_000_000

export function diffLines(before: string, after: string): DiffLine[] {
  const a = lines(before),
    b = lines(after)
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const n = a.length - head - tail,
    m = b.length - head - tail
  const out: DiffLine[] = a.slice(0, head).map((text, i) => ({ kind: "same", before: i + 1, after: i + 1, text }))
  const del = (i: number): DiffLine => ({ kind: "del", before: head + i + 1, after: undefined, text: a[head + i]! })
  const ins = (j: number): DiffLine => ({ kind: "ins", before: undefined, after: head + j + 1, text: b[head + j]! })
  if (n * m > LIMIT) {
    // Two very different long files: the whole middle is replaced, which is true and stays fast.
    for (let i = 0; i < n; i++) out.push(del(i))
    for (let j = 0; j < m; j++) out.push(ins(j))
  } else {
    const width = m + 1
    const lcs = new Uint32Array((n + 1) * width)
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        lcs[i * width + j] =
          a[head + i] === b[head + j] ? lcs[(i + 1) * width + j + 1]! + 1 : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!)
    let i = 0,
      j = 0
    while (i < n || j < m) {
      if (i < n && j < m && a[head + i] === b[head + j]) {
        out.push({ kind: "same", before: head + i + 1, after: head + j + 1, text: a[head + i]! })
        i++
        j++
      } else if (i < n && (j === m || lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!)) out.push(del(i++))
      else out.push(ins(j++))
    }
  }
  for (let k = tail; k > 0; k--) {
    const i = a.length - k
    out.push({ kind: "same", before: i + 1, after: b.length - k + 1, text: a[i]! })
  }
  return out
}

export type DiffRow = DiffLine | { readonly kind: "gap"; readonly count: number }
/** Leaves out long runs of unchanged lines, keeping a few around every change. */
export function foldSame(diff: readonly DiffLine[], context = 3): DiffRow[] {
  const near = new Uint8Array(diff.length)
  diff.forEach((l, i) => {
    if (l.kind !== "same") near.fill(1, Math.max(0, i - context), i + context + 1)
  })
  const out: DiffRow[] = []
  for (let i = 0; i < diff.length; i++) {
    if (near[i]) out.push(diff[i]!)
    else {
      const last = out.at(-1)
      if (last?.kind === "gap") out[out.length - 1] = { kind: "gap", count: last.count + 1 }
      else out.push({ kind: "gap", count: 1 })
    }
  }
  return out
}
