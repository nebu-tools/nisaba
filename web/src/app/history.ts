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

/** Split text into lines, treating empty string as 0 lines. */
function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split("\n")
  // Drop a single trailing empty element from a trailing newline so line counts match editors.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop()
  return lines
}

/**
 * Computes a line-by-line diff from `checkpointText` (old) to `currentText` (new).
 *
 * Lines present only in `checkpointText` are marked `"del"` (removed since the
 * checkpoint); lines present only in `currentText` are marked `"add"` (added
 * since the checkpoint).
 */
export function diffLines(checkpointText: string, currentText: string): DiffLine[] {
  const oldLines = splitLines(checkpointText)
  const newLines = splitLines(currentText)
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
    out.push({ kind: "context", oldLine: i + 1, newLine: i + 1, text: oldLines[i]! })
  }

  const midOld = oldLines.slice(prefix, m - suffix)
  const midNew = newLines.slice(prefix, n - suffix)
  const mo = midOld.length
  const mn = midNew.length

  // Guard against quadratic memory on huge edits (e.g. > 2M DP cells).
  if (mo * mn > 2_000_000) {
    for (let i = 0; i < mo; i++) {
      out.push({ kind: "del", oldLine: prefix + i + 1, text: midOld[i]! })
    }
    for (let j = 0; j < mn; j++) {
      out.push({ kind: "add", newLine: prefix + j + 1, text: midNew[j]! })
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
        out.push({
          kind: "context",
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
          text: midOld[i]!,
        })
        i++
        j++
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
        out.push({ kind: "del", oldLine: prefix + i + 1, text: midOld[i]! })
        i++
      } else {
        out.push({ kind: "add", newLine: prefix + j + 1, text: midNew[j]! })
        j++
      }
    }
    while (i < mo) {
      out.push({ kind: "del", oldLine: prefix + i + 1, text: midOld[i]! })
      i++
    }
    while (j < mn) {
      out.push({ kind: "add", newLine: prefix + j + 1, text: midNew[j]! })
      j++
    }
  }

  for (let k = 0; k < suffix; k++) {
    const oi = m - suffix + k
    const ni = n - suffix + k
    out.push({ kind: "context", oldLine: oi + 1, newLine: ni + 1, text: oldLines[oi]! })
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
