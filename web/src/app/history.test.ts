import { describe, expect, test } from "vitest"
import {
  checkpointKindLabel,
  checkpointLabel,
  diffLines,
  diffStats,
  fileStatusLabel,
  formatCheckpointTime,
} from "./history"

describe("history diffLines", () => {
  test("identical texts produce only context lines", () => {
    const lines = diffLines("alpha\nbeta\n", "alpha\nbeta\n")
    expect(lines).toEqual([
      { kind: "context", oldLine: 1, newLine: 1, text: "alpha" },
      { kind: "context", oldLine: 2, newLine: 2, text: "beta" },
    ])
    expect(diffStats(lines)).toEqual({ added: 0, removed: 0 })
  })

  test("detects added, removed, and modified lines", () => {
    const oldText = "= Title\nFirst line\nSecond line\nEnd\n"
    const newText = "= Title\nFirst line edited\nSecond line\nAdded line\nEnd\n"
    const lines = diffLines(oldText, newText)
    expect(lines).toEqual([
      { kind: "context", oldLine: 1, newLine: 1, text: "= Title" },
      { kind: "del", oldLine: 2, text: "First line" },
      { kind: "add", newLine: 2, text: "First line edited" },
      { kind: "context", oldLine: 3, newLine: 3, text: "Second line" },
      { kind: "add", newLine: 4, text: "Added line" },
      { kind: "context", oldLine: 4, newLine: 5, text: "End" },
    ])
    expect(diffStats(lines)).toEqual({ added: 2, removed: 1 })
  })

  test("handles empty old or new text", () => {
    expect(diffLines("", "a\nb\n")).toEqual([
      { kind: "add", newLine: 1, text: "a" },
      { kind: "add", newLine: 2, text: "b" },
    ])
    expect(diffLines("a\n", "")).toEqual([{ kind: "del", oldLine: 1, text: "a" }])
  })

  test("preserves final-newline changes on single-line and multi-line text", () => {
    const addedNl = diffLines("text", "text\n")
    expect(diffStats(addedNl)).toEqual({ added: 1, removed: 1 })
    expect(addedNl).toEqual([
      { kind: "del", oldLine: 1, text: "text" },
      { kind: "context", text: "\\ No newline at end of file" },
      { kind: "add", newLine: 1, text: "text" },
    ])

    const removedNl = diffLines("text\n", "text")
    expect(diffStats(removedNl)).toEqual({ added: 1, removed: 1 })
    expect(removedNl).toEqual([
      { kind: "del", oldLine: 1, text: "text" },
      { kind: "add", newLine: 1, text: "text" },
      { kind: "context", text: "\\ No newline at end of file" },
    ])

    const multiAddedNl = diffLines("a\nb", "a\nb\n")
    expect(diffStats(multiAddedNl)).toEqual({ added: 1, removed: 1 })
    expect(multiAddedNl).toEqual([
      { kind: "context", oldLine: 1, newLine: 1, text: "a" },
      { kind: "del", oldLine: 2, text: "b" },
      { kind: "context", text: "\\ No newline at end of file" },
      { kind: "add", newLine: 2, text: "b" },
    ])

    const bothWithoutNl = diffLines("a\nb", "a\nb")
    expect(diffStats(bothWithoutNl)).toEqual({ added: 0, removed: 0 })
    expect(bothWithoutNl).toEqual([
      { kind: "context", oldLine: 1, newLine: 1, text: "a" },
      { kind: "context", oldLine: 2, newLine: 2, text: "b" },
    ])
  })
})

describe("history labels and formatting", () => {
  test("checkpointLabel uses name or kind fallback", () => {
    expect(checkpointLabel({ name: "Before edits", kind: "manual" })).toBe("Before edits")
    expect(checkpointLabel({ name: "  ", kind: "auto" })).toBe("Automatic checkpoint")
    expect(checkpointLabel({ name: null, kind: "restore" })).toBe("Before restore")
    expect(checkpointLabel({ name: null, kind: "import" })).toBe("Before import")
  })

  test("kind and status labels are readable", () => {
    expect(checkpointKindLabel("manual")).toBe("Manual")
    expect(checkpointKindLabel("auto")).toBe("Auto")
    expect(checkpointKindLabel("restore")).toBe("Restore")
    expect(checkpointKindLabel("import")).toBe("Import")
    expect(fileStatusLabel("modified")).toBe("Changed")
    expect(fileStatusLabel("removed")).toBe("Removed since")
    expect(fileStatusLabel("added")).toBe("Added since")
    expect(fileStatusLabel("unchanged")).toBe("Unchanged")
  })

  test("formatCheckpointTime formats relative ages", () => {
    const now = 1_700_000_000_000
    const sec = Math.floor(now / 1000)
    expect(formatCheckpointTime(sec - 10, now)).toBe("Just now")
    expect(formatCheckpointTime(sec - 5 * 60, now)).toBe("5m ago")
    expect(formatCheckpointTime(sec - 3 * 3600, now)).toBe("3h ago")
    expect(formatCheckpointTime(sec - 2 * 86400, now)).toBe("2d ago")
  })
})
