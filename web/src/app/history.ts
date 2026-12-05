/**
 * Pure helpers for the History panel: line-by-line diffs, checkpoint labels,
 * and time formatting.
 */
import type { Checkpoint, CheckpointFileStatus, CheckpointKind } from "./api.gen"

export interface DiffLine {
  kind: "context" | "add" | "del"
  /** 1-based line number in the checkpoint version. */
  oldLine?: number
  /** 1-based line number in the current version. */
  newLine?: number
  text: string
}

/** Split text into raw lines, keeping any trailing "\n" attached so EOL changes diff cleanly. */
function splitRawLines(text: string): string[] {
  if (text.length === 0) return []
  const out: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") {
      out.push(text.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < text.length) out.push(text.slice(start))
  return out
}

function pushDiffLine(
  out: DiffLine[],
  kind: DiffLine["kind"],
  raw: string,
  lineNumbers: { oldLine?: number; newLine?: number },
): void {
  const hasNewline = raw.endsWith("\n")
  const text = hasNewline ? raw.slice(0, -1) : raw
  out.push({ kind, ...lineNumbers, text })
  if (kind !== "context" && !hasNewline) {
    out.push({ kind: "context", text: "\\ No newline at end of file" })
  }
}

/**
 * Computes a line-by-line diff from `checkpointText` (old) to `currentText` (new).
 *
 * Lines present only in `checkpointText` are marked `"del"` (removed since the
 * checkpoint); lines present only in `currentText` are marked `"add"` (added
 * since the checkpoint). Trailing-newline differences are preserved so files
 * differing only by a final newline are never reported as identical.
 */
export function diffLines(checkpointText: string, currentText: string): DiffLine[] {
  const oldLines = splitRawLines(checkpointText)
  const newLines = splitRawLines(currentText)
  const m = oldLines.length
  const n = newLines.length

  // Trim shared prefix and suffix to keep the DP table small on large files.
  let prefix = 0
  while (prefix < m && prefix < n && oldLines[prefix] === newLines[prefix]) prefix++

  let suffix = 0
  while (
    suffix < m - prefix &&
    suffix < n - prefix &&
    oldLines[m - 1 - suffix] === newLines[n - 1 - suffix]
  ) {
    suffix++
  }

  const out: DiffLine[] = []
  for (let i = 0; i < prefix; i++) {
    pushDiffLine(out, "context", oldLines[i]!, { oldLine: i + 1, newLine: i + 1 })
  }

  const midOld = oldLines.slice(prefix, m - suffix)
  const midNew = newLines.slice(prefix, n - suffix)
  const mo = midOld.length
  const mn = midNew.length

  // Guard against quadratic memory on huge edits (e.g. > 2M DP cells).
  if (mo * mn > 2_000_000) {
    for (let i = 0; i < mo; i++) {
      pushDiffLine(out, "del", midOld[i]!, { oldLine: prefix + i + 1 })
    }
    for (let j = 0; j < mn; j++) {
      pushDiffLine(out, "add", midNew[j]!, { newLine: prefix + j + 1 })
    }
  } else if (mo > 0 || mn > 0) {
    // Standard LCS table on the differing middle slice.
    const cols = mn + 1
    const dp = new Uint32Array((mo + 1) * cols)
    for (let i = mo - 1; i >= 0; i--) {
      const row = i * cols
      const nextRow = (i + 1) * cols
      for (let j = mn - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) {
          dp[row + j] = dp[nextRow + j + 1]! + 1
        } else {
          const down = dp[nextRow + j]!
          const right = dp[row + j + 1]!
          dp[row + j] = down >= right ? down : right
        }
      }
    }
    let i = 0
    let j = 0
    while (i < mo && j < mn) {
      if (midOld[i] === midNew[j]) {
        pushDiffLine(out, "context", midOld[i]!, {
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
        })
        i++
        j++
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
        pushDiffLine(out, "del", midOld[i]!, { oldLine: prefix + i + 1 })
        i++
      } else {
        pushDiffLine(out, "add", midNew[j]!, { newLine: prefix + j + 1 })
        j++
      }
    }
    while (i < mo) {
      pushDiffLine(out, "del", midOld[i]!, { oldLine: prefix + i + 1 })
      i++
    }
    while (j < mn) {
      pushDiffLine(out, "add", midNew[j]!, { newLine: prefix + j + 1 })
      j++
    }
  }

  for (let k = 0; k < suffix; k++) {
    const oi = m - suffix + k
    const ni = n - suffix + k
    pushDiffLine(out, "context", oldLines[oi]!, { oldLine: oi + 1, newLine: ni + 1 })
  }

  return out
}

export function diffStats(lines: readonly DiffLine[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of lines) {
    if (line.kind === "add") added++
    else if (line.kind === "del") removed++
  }
  return { added, removed }
}

export function checkpointLabel(cp: Pick<Checkpoint, "name" | "kind">): string {
  const trimmed = cp.name?.trim()
  if (trimmed) return trimmed
  switch (cp.kind) {
    case "auto":
      return "Automatic checkpoint"
    case "restore":
      return "Before restore"
    case "import":
      return "Before import"
    case "manual":
      return "Checkpoint"
  }
}

export function checkpointKindLabel(kind: CheckpointKind): string {
  switch (kind) {
    case "manual":
      return "Manual"
    case "auto":
      return "Auto"
    case "restore":
      return "Restore"
    case "import":
      return "Import"
  }
}

export function fileStatusLabel(status: CheckpointFileStatus): string {
  switch (status) {
    case "modified":
      return "Changed"
    case "removed":
      return "Removed since"
    case "added":
      return "Added since"
    case "unchanged":
      return "Unchanged"
  }
}

export function formatCheckpointTime(unixSeconds: number, nowMs = Date.now()): string {
  const diffSec = Math.floor((nowMs - unixSeconds * 1000) / 1000)
  if (diffSec < 60) return "Just now"
  const mins = Math.floor(diffSec / 60)
  if (mins < 60) return `${mins}m ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d ago`
  return new Date(unixSeconds * 1000).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
}
