/**
 * Tracked changes (`ins` / `del` rich-text marks), review views, and comment
 * threads (`threads` root map) over a project's Loro document (DESIGN.md §5).
 */
import { UndoManager, Cursor, LoroList, LoroMap, type LoroDoc, type LoroText } from "loro-crdt"
import type { View } from "../api/api.gen"
import type { ProjectFile } from "./files"

export const INSERTED = "ins"
export const DELETED = "del"

/** Configures the rich-text mark expansion rules on a Loro document. */
export function configureTextStyles(doc: LoroDoc): void {
  doc.configTextStyle({
    [INSERTED]: { expand: "after" },
    [DELETED]: { expand: "none" },
  })
}

export interface MarkMeta {
  opId?: string
  id: string
  author: string
  time: number
}

export function newReviewId(): string {
  return [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("")
}

export function encodeMark(meta: MarkMeta): string {
  return JSON.stringify(meta)
}

export function parseMark(value: unknown): MarkMeta | undefined {
  if (typeof value !== "string") return undefined
  try {
    const parsed = JSON.parse(value) as Partial<MarkMeta>
    if (
      typeof parsed.id !== "string" ||
      !parsed.id ||
      typeof parsed.author !== "string" ||
      !parsed.author ||
      typeof parsed.time !== "number"
    ) {
      return undefined
    }
    return {
      ...(typeof parsed.opId === "string" && parsed.opId ? { opId: parsed.opId } : {}),
      id: parsed.id,
      author: parsed.author,
      time: parsed.time,
    }
  } catch {
    return undefined
  }
}

// ---- Review views & UTF-16 offset projection ------------------------------

export interface ProjectedSegment {
  projectedStart: number
  originalStart: number
  length: number
}

export interface ProjectedText {
  text: string
  originalLength: number
  segments: ProjectedSegment[]
}

/**
 * Projects a LoroText into `view`, returning the projected string and a UTF-16
 * segment map for translating compiler diagnostic offsets back to the original
 * editor document.
 *
 * Matches `crates/nisaba-server/src/project.rs::project_text_in_view` byte-for-byte.
 */
export function projectTextInView(text: LoroText, view: View): ProjectedText {
  if (view === "written") {
    const s = text.toString()
    return {
      text: s,
      originalLength: s.length,
      segments: s.length > 0 ? [{ projectedStart: 0, originalStart: 0, length: s.length }] : [],
    }
  }
  const drop = view === "applied" ? DELETED : INSERTED
  const parts: string[] = []
  const segments: ProjectedSegment[] = []
  let origPos = 0
  let projPos = 0
  for (const delta of text.toDelta()) {
    if (typeof delta.insert !== "string") continue
    const len = delta.insert.length
    const attr = delta.attributes?.[drop]
    const marked = attr !== undefined && attr !== null
    if (!marked && len > 0) {
      parts.push(delta.insert)
      const last = segments[segments.length - 1]
      if (last && last.originalStart + last.length === origPos && last.projectedStart + last.length === projPos) {
        last.length += len
      } else {
        segments.push({ projectedStart: projPos, originalStart: origPos, length: len })
      }
      projPos += len
    }
    origPos += len
  }
  return { text: parts.join(""), originalLength: origPos, segments }
}

/** Returns only the projected string for `view`. */
export function textInView(text: LoroText, view: View): string {
  return projectTextInView(text, view).text
}

/** Maps a UTF-16 offset in projected text back to its original UTF-16 offset. */
export function toOriginalOffset(proj: ProjectedText, projectedOffset: number, isEnd: boolean): number {
  if (proj.segments.length === 0) return 0
  for (const seg of proj.segments) {
    const segEnd = seg.projectedStart + seg.length
    if (projectedOffset < segEnd) {
      return seg.originalStart + Math.max(0, projectedOffset - seg.projectedStart)
    }
    if (isEnd && projectedOffset === segEnd) {
      return seg.originalStart + seg.length
    }
  }
  const last = proj.segments[proj.segments.length - 1]!
  return last.originalStart + last.length
}

/** Maps a UTF-16 range `[start, end]` in projected text back to original UTF-16 offsets. */
export function toOriginalRange(proj: ProjectedText, start: number, end: number): { start: number; end: number } {
  const origStart = toOriginalOffset(proj, start, false)
  const origEnd = end <= start ? origStart : Math.max(origStart, toOriginalOffset(proj, end, true))
  return { start: origStart, end: origEnd }
}

/** Maps a UTF-16 offset in original text forward to its UTF-16 offset in projected text. */
export function toProjectedOffset(proj: ProjectedText, originalOffset: number): number {
  if (proj.segments.length === 0) return 0
  const clamped = Math.max(0, originalOffset)
  for (const seg of proj.segments) {
    if (clamped < seg.originalStart) {
      return seg.projectedStart
    }
    const segEnd = seg.originalStart + seg.length
    if (clamped <= segEnd) {
      return seg.projectedStart + (clamped - seg.originalStart)
    }
  }
  const last = proj.segments[proj.segments.length - 1]!
  return last.projectedStart + last.length
}

// ---- Tracked change spans & accept / reject -------------------------------

export interface SuggestionSpan {
  opId?: string
  id: string
  kind: "ins" | "del"
  author: string
  time: number
  fileId: string
  filePath: string
  /** UTF-16 offsets in the Loro text. */
  from: number
  to: number
  text: string
}

/** Lists all `ins` and `del` spans in `text`, coalescing contiguous runs with the same kind and id. */
export function listSuggestions(text: LoroText, fileId: string, filePath: string): SuggestionSpan[] {
  const out: SuggestionSpan[] = []
  const lastByKind: Partial<Record<"ins" | "del", SuggestionSpan>> = {}
  let pos = 0
  for (const delta of text.toDelta()) {
    if (typeof delta.insert !== "string") continue
    const len = delta.insert.length
    const from = pos
    const to = pos + len
    pos = to
    if (len === 0 || !delta.attributes) continue

    for (const kind of [INSERTED, DELETED] as const) {
      const meta = parseMark(delta.attributes[kind])
      if (!meta) continue
      const prev = lastByKind[kind]
      if (prev && prev.id === meta.id && prev.to === from) {
        prev.to = to
        prev.text += delta.insert
      } else {
        const span: SuggestionSpan = {
          id: meta.id,
          ...(meta.opId ? { opId: meta.opId } : {}),
          kind,
          author: meta.author,
          time: meta.time,
          fileId,
          filePath,
          from,
          to,
          text: delta.insert,
        }
        out.push(span)
        lastByKind[kind] = span
      }
    }
  }
  return out
}

export function allSuggestions(files: ProjectFile[]): SuggestionSpan[] {
  const out: SuggestionSpan[] = []
  for (const file of files) {
    if (!file.text) continue
    out.push(...listSuggestions(file.text, file.id, file.path))
  }
  return out
}

/**
 * Accepts a single suggestion:
 * - `ins`: removes the `ins` mark (text stays).
 * - `del`: deletes the text.
 */
export function acceptSuggestion(doc: LoroDoc, text: LoroText, span: Pick<SuggestionSpan, "kind" | "from" | "to">, origin?: string): void {
  if (span.to <= span.from) return
  if (span.kind === "ins") text.unmark({ start: span.from, end: span.to }, INSERTED)
  else text.delete(span.from, span.to - span.from)
  doc.commit(origin ? { origin } : undefined)
}

/**
 * Rejects a single suggestion:
 * - `ins`: deletes the text.
 * - `del`: removes the `del` mark (text stays).
 */
export function rejectSuggestion(doc: LoroDoc, text: LoroText, span: Pick<SuggestionSpan, "kind" | "from" | "to">, origin?: string): void {
  if (span.to <= span.from) return
  if (span.kind === "ins") text.delete(span.from, span.to - span.from)
  else text.unmark({ start: span.from, end: span.to }, DELETED)
  doc.commit(origin ? { origin } : undefined)
}

/** Accepts every suggestion across `files` in a single Loro commit. */
export function acceptAllSuggestions(doc: LoroDoc, files: ProjectFile[]): number {
  let count = 0
  for (const file of files) {
    if (!file.text) continue
    const spans = listSuggestions(file.text, file.id, file.path)
    // First remove `ins` marks, then delete `del` ranges from back to front so offsets stay valid.
    for (const s of spans) {
      if (s.kind === "ins" && s.to > s.from) {
        file.text.unmark({ start: s.from, end: s.to }, INSERTED)
        count++
      }
    }
    const dels = listSuggestions(file.text, file.id, file.path)
      .filter((s) => s.kind === "del" && s.to > s.from)
      .sort((a, b) => b.from - a.from)
    for (const s of dels) {
      file.text.delete(s.from, s.to - s.from)
      count++
    }
  }
  if (count > 0) doc.commit({ origin: "decision" })
  return count
}

/** Rejects every suggestion across `files` in a single Loro commit. */
export function rejectAllSuggestions(doc: LoroDoc, files: ProjectFile[]): number {
  let count = 0
  for (const file of files) {
    if (!file.text) continue
    const spans = listSuggestions(file.text, file.id, file.path)
    for (const s of spans) {
      if (s.kind === "del" && s.to > s.from) {
        file.text.unmark({ start: s.from, end: s.to }, DELETED)
        count++
      }
    }
    const ins = listSuggestions(file.text, file.id, file.path)
      .filter((s) => s.kind === "ins" && s.to > s.from)
      .sort((a, b) => b.from - a.from)
    for (const s of ins) {
      file.text.delete(s.from, s.to - s.from)
      count++
    }
  }
  if (count > 0) doc.commit({ origin: "decision" })
  return count
}

// ---- Comment threads (`threads` root map) ---------------------------------

export interface CommentMessage {
  id: string
  author: string
  time: number
  body: string
  edited: boolean
}

export interface CommentThread {
  id: string
  fileId: string
  filePath: string | undefined
  /** Resolved UTF-16 offsets in the file's Loro text. */
  start: number
  end: number
  /** True when the anchored file or anchored text has been deleted. */
  removed: boolean
  quote: string
  resolved: boolean
  messages: CommentMessage[]
}

function resolveCursor(doc: LoroDoc, raw: unknown): number | undefined {
  if (!(raw instanceof Uint8Array) || raw.length === 0) return undefined
  try {
    const cursor = Cursor.decode(raw)
    return doc.getCursorPos(cursor)?.offset
  } catch {
    return undefined
  }
}

export function listThreads(doc: LoroDoc, files: ProjectFile[]): CommentThread[] {
  const byId = new Map(files.map((f) => [f.id, f]))
  const threads = doc.getMap("threads")
  const out: CommentThread[] = []
  for (const id of threads.keys()) {
    const entry = threads.get(id) as LoroMap | undefined
    if (!entry || typeof entry.get !== "function") continue
    const fileId = entry.get("file")
    if (typeof fileId !== "string") continue
    const file = byId.get(fileId)
    const quote = typeof entry.get("quote") === "string" ? (entry.get("quote") as string) : ""
    const resolved = entry.get("resolved") === true
    const startPos = file?.text ? resolveCursor(doc, entry.get("start")) : undefined
    const endPos = file?.text ? resolveCursor(doc, entry.get("end")) : undefined
    const maxLen = file?.text?.length ?? 0
    const rawStart = startPos !== undefined ? Math.min(Math.max(0, startPos), maxLen) : 0
    const rawEnd = endPos !== undefined ? Math.min(Math.max(0, endPos), maxLen) : rawStart
    const start = Math.min(rawStart, rawEnd)
    const end = Math.max(rawStart, rawEnd)
    // When the anchored text is deleted, both cursors collapse to the same position (DESIGN.md §5).
    const removed = !file?.text || startPos === undefined || endPos === undefined || (quote.length > 0 && start === end)

    const list = entry.get("messages") as LoroList | undefined
    const messages: CommentMessage[] = []
    if (list && typeof list.length === "number") {
      for (let i = 0; i < list.length; i++) {
        const m = list.get(i) as LoroMap | undefined
        if (!m || typeof m.get !== "function") continue
        const mid = m.get("id")
        const author = m.get("author")
        const time = m.get("time")
        const body = m.get("body")
        const edited = m.get("edited") === true
        if (typeof mid === "string" && typeof author === "string" && typeof time === "number" && typeof body === "string") {
          messages.push({ id: mid, author, time, body, edited })
        }
      }
    }
    out.push({
      id,
      fileId,
      filePath: file?.path,
      start,
      end,
      removed,
      quote,
      resolved,
      messages,
    })
  }
  return out.sort((a, b) => {
    const ta = a.messages[0]?.time ?? 0
    const tb = b.messages[0]?.time ?? 0
    return ta !== tb ? ta - tb : a.id.localeCompare(b.id)
  })
}

export function createThread(
  doc: LoroDoc,
  fileId: string,
  text: LoroText,
  from: number,
  to: number,
  author: string,
  body: string,
  now = Date.now(),
): string {
  const start = Math.max(0, Math.min(from, to, text.length))
  const end = Math.max(start, Math.min(Math.max(from, to), text.length))
  const quote = text.toString().slice(start, end)
  const startCursor = text.getCursor(start, 1) ?? text.getCursor(start, 0)
  const endCursor = text.getCursor(end, -1) ?? text.getCursor(end, 0)
  const id = newReviewId()
  const thread = doc.getMap("threads").setContainer(id, new LoroMap())
  thread.set("file", fileId)
  thread.set("start", startCursor ? startCursor.encode() : new Uint8Array())
  thread.set("end", endCursor ? endCursor.encode() : new Uint8Array())
  thread.set("quote", quote)
  thread.set("resolved", false)
  const messages = thread.setContainer("messages", new LoroList())
  const first = messages.pushContainer(new LoroMap())
  first.set("id", newReviewId())
  first.set("author", author)
  first.set("time", now)
  first.set("body", body)
  first.set("edited", false)
  doc.commit({ origin: "comment" })
  return id
}

export function replyThread(doc: LoroDoc, threadId: string, author: string, body: string, now = Date.now()): string | undefined {
  const thread = doc.getMap("threads").get(threadId) as LoroMap | undefined
  if (!thread || typeof thread.get !== "function") return undefined
  const messages = thread.get("messages") as LoroList | undefined
  if (!messages || typeof messages.pushContainer !== "function") return undefined
  const id = newReviewId()
  const msg = messages.pushContainer(new LoroMap())
  msg.set("id", id)
  msg.set("author", author)
  msg.set("time", now)
  msg.set("body", body)
  msg.set("edited", false)
  doc.commit({ origin: "comment" })
  return id
}

export function editMessage(doc: LoroDoc, threadId: string, messageId: string, body: string): boolean {
  const thread = doc.getMap("threads").get(threadId) as LoroMap | undefined
  if (!thread || typeof thread.get !== "function") return false
  const messages = thread.get("messages") as LoroList | undefined
  if (!messages || typeof messages.length !== "number") return false
  for (let i = 0; i < messages.length; i++) {
    const m = messages.get(i) as LoroMap | undefined
    if (m && typeof m.get === "function" && m.get("id") === messageId) {
      m.set("body", body)
      m.set("edited", true)
      doc.commit({ origin: "comment" })
      return true
    }
  }
  return false
}

export function setThreadResolved(doc: LoroDoc, threadId: string, resolved: boolean): boolean {
  const thread = doc.getMap("threads").get(threadId) as LoroMap | undefined
  if (!thread || typeof thread.set !== "function") return false
  thread.set("resolved", resolved)
  doc.commit({ origin: "comment" })
  return true
}

/** One step per decision, including split spans of a replacement. */
export class Decisions {
  private manager: UndoManager
  private boundaries: { text: LoroText; cursor: Cursor; id: string; width: number }[] = []
  constructor(private doc: LoroDoc) {
    this.manager = new UndoManager(doc, {
      mergeInterval: 0,
      maxUndoSteps: 1,
      excludeOriginPrefixes: ["cm:", "comment", "tree", "boundary"],
    })
  }
  apply(files: ProjectFile[], action: "accept" | "reject", id?: string) {
    const spans = allSuggestions(files)
    const target = spans.find((s) => s.id === id)
    const selected =
      id === undefined
        ? spans
        : spans.filter(
            (s) => s.id === id || (target?.opId && target.opId === s.opId && target.fileId === s.fileId && target.author === s.author),
          )
    if (!selected.length) return 0
    // Loro's expand-after restores an insertion over later typing at its
    // right edge. Remember its last character so undo can trim that tail.
    this.boundaries = []
    if (action === "accept")
      for (const mark of selected) {
        if (mark.kind !== "ins") continue
        const text = files.find((f) => f.id === mark.fileId)?.text
        const width = /[\uDC00-\uDFFF]$/.test(mark.text) ? 2 : 1
        const cursor = text?.getCursor(mark.to - width, 0)
        if (text && cursor) this.boundaries.push({ text, cursor, id: mark.id, width })
      }
    const erase = action === "accept" ? "del" : "ins"
    for (const s of selected.filter((s) => s.kind !== erase)) {
      files.find((f) => f.id === s.fileId)?.text?.unmark({ start: s.from, end: s.to }, s.kind)
    }
    for (const s of selected.filter((s) => s.kind === erase).sort((a, b) => b.from - a.from)) {
      files.find((f) => f.id === s.fileId)?.text?.delete(s.from, s.to - s.from)
    }
    if (selected.length) this.doc.commit({ origin: "decision" })
    return selected.length
  }
  get available() {
    return this.manager.canUndo()
  }
  undo() {
    if (!this.available || !this.manager.undo()) return false
    for (const { text, cursor, id, width } of this.boundaries) {
      const pos = this.doc.getCursorPos(cursor)
      if (!pos) continue
      const end = pos.offset + width
      const mark = listSuggestions(text, "", "").find((s) => s.id === id && s.from < end && s.to > end)
      if (mark) text.unmark({ start: end, end: mark.to }, INSERTED)
    }
    this.doc.commit({ origin: "boundary" })
    this.boundaries = []
    return true
  }
  destroy() {
    this.manager.free()
  }
}

/** Only an explicit operation shared by both kinds creates a replacement. */
export function groupSuggestions(spans: SuggestionSpan[]) {
  const byOperation = new Map<string, SuggestionSpan[]>()
  for (const s of spans) {
    const key = JSON.stringify([s.fileId, s.author, s.opId ?? null, s.opId ? null : s.id])
    const group = byOperation.get(key) ?? []
    group.push(s)
    byOperation.set(key, group)
  }
  return Array.from(byOperation.values(), (parts) => {
    const first = parts[0]!
    const kind = first.opId && parts.some((p) => p.kind !== first.kind) ? ("replace" as const) : first.kind
    return { id: first.id, kind, parts }
  })
}
