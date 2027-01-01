/**
 * Binds one CodeMirror view to one Loro text.
 *
 * - An edit in the editor is written to the Loro text in the same step and
 *   committed with this binding's own origin. Nothing waits for the network.
 * - Every other change to that text reaches the editor as the same deltas
 *   Loro reports: an import from the server, an undo, a replace across the
 *   project. Changes to other files are ignored.
 * - Undo and redo go through Loro's UndoManager, so they undo this person's
 *   changes and leave other people's text alone.
 *
 * Loro's JavaScript text positions and CodeMirror's positions are both
 * UTF-16 offsets. CodeMirror represents every line break as `\n` (length 1),
 * while Loro preserves `\r\n` (length 2), so offsets are mapped across the
 * boundary whenever a file contains CRLF line endings.
 */
import { Annotation, EditorSelection, type ChangeSet, type ChangeSpec, type Extension } from "@codemirror/state"
import { EditorView, ViewPlugin, keymap, type ViewUpdate } from "@codemirror/view"
import { UndoManager, type Cursor, type LoroDoc, type LoroEventBatch, type LoroText } from "loro-crdt"
import { TREE_ORIGIN } from "../sync/files"
import { DELETED, INSERTED, encodeMark, newReviewId, parseMark } from "../sync/review"

/** Marks a transaction that brings a change from Loro into the editor. */
export const fromLoro = Annotation.define<boolean>()

/** Normalizes CRLF line endings to LF for CodeMirror while leaving standalone CR untouched. */
export function stripCrlf(text: string): string {
  return text.includes("\r\n") ? text.replace(/\r\n/g, "\n") : text
}

/** Maps a UTF-16 offset in Loro text (which may contain `\r\n`) to CodeMirror's LF text. */
export function loroToCmOffset(loro: string, offset: number): number {
  const target = Math.max(0, Math.min(offset, loro.length))
  if (!loro.includes("\r\n")) return target
  let removed = 0
  for (let i = loro.indexOf("\r\n"); i !== -1 && i < target; i = loro.indexOf("\r\n", i + 2)) removed++
  return target - removed
}

/** Maps a UTF-16 offset in CodeMirror's LF text to Loro text (which may contain `\r\n`). */
export function cmToLoroOffset(loro: string, offset: number): number {
  const target = Math.max(0, offset)
  if (!loro.includes("\r\n")) return Math.min(target, loro.length)
  let added = 0
  for (let i = loro.indexOf("\r\n"); i !== -1 && i < target + added; i = loro.indexOf("\r\n", i + 2)) added++
  return Math.min(target + added, loro.length)
}

/** Minimal single-span replacement turning `before` into `after`, or undefined when equal. */
export function minimalDiff(before: string, after: string): { from: number; to: number; insert: string } | undefined {
  if (before === after) return undefined
  const minLen = Math.min(before.length, after.length)
  let prefix = 0
  while (prefix < minLen && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++
  let suffix = 0
  while (suffix < minLen - prefix && before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)) {
    suffix++
  }
  return {
    from: prefix,
    to: before.length - suffix,
    insert: after.slice(prefix, after.length - suffix),
  }
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff

/** Returns the `ins`/`del` mark ids on the single codepoint immediately before or after `at`. */
function neighborMarks(
  text: LoroText,
  cur: string,
  at: number,
  side: "before" | "after",
): { ins: string | undefined; del: string | undefined } | undefined {
  let start: number
  let end: number
  if (side === "before") {
    if (at <= 0) return undefined
    const step = at >= 2 && isLowSurrogate(cur.charCodeAt(at - 1)) && isHighSurrogate(cur.charCodeAt(at - 2)) ? 2 : 1
    start = at - step
    end = at
  } else {
    if (at >= cur.length) return undefined
    const step = at + 2 <= cur.length && isHighSurrogate(cur.charCodeAt(at)) && isLowSurrogate(cur.charCodeAt(at + 1)) ? 2 : 1
    start = at
    end = at + step
  }
  const delta = text.sliceDelta(start, end)[0]
  const attrs = delta?.attributes
  if (!attrs) return undefined
  const ins = parseMark(attrs[INSERTED])?.id
  const del = parseMark(attrs[DELETED])?.id
  return ins || del ? { ins, del } : undefined
}

/**
 * Applies a CodeMirror ChangeSet to `text`, preserving CRLF offsets and line endings.
 *
 * Mirrors `crates/nisaba-server/src/review.rs::settle`: direct typing that merely
 * touches the right edge of a suggestion (`ins` uses `expand: "after"`) does not
 * get absorbed into that suggestion, while editing strictly inside a suggestion keeps
 * the surrounding mark.
 */
export function applyChangesToLoro(text: LoroText, changes: ChangeSet, loroBefore = text.toString()): void {
  const useCrlf = loroBefore.includes("\r\n")
  let cur = loroBefore
  let shift = 0
  let mutated = false
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    if (mutated) cur = text.toString()
    const loroFrom = cmToLoroOffset(loroBefore, fromA) + shift
    const loroTo = cmToLoroOffset(loroBefore, toA) + shift
    let insert = inserted.toString()
    if (useCrlf) insert = insert.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n")

    // Only a non-empty insert with a marked left neighbor can inherit `ins` (expand: "after")
    // or `del` (strictly inside a `del` span).
    const before = insert.length > 0 ? neighborMarks(text, cur, loroFrom, "before") : undefined
    let throughIns: string | undefined
    let throughDel: string | undefined
    if (before) {
      const after = neighborMarks(text, cur, loroTo, "after")
      throughIns = before.ins && before.ins === after?.ins ? before.ins : undefined
      throughDel = before.del && before.del === after?.del ? before.del : undefined
    }

    if (loroTo > loroFrom) text.delete(loroFrom, loroTo - loroFrom)
    if (insert.length > 0) {
      text.insert(loroFrom, insert)
      if (before) {
        let strayIns = false
        let strayDel = false
        for (const delta of text.sliceDelta(loroFrom, loroFrom + insert.length)) {
          const ins = parseMark(delta.attributes?.[INSERTED])?.id
          const del = parseMark(delta.attributes?.[DELETED])?.id
          if (ins && ins !== throughIns) strayIns = true
          if (del && del !== throughDel) strayDel = true
        }
        if (strayIns) text.unmark({ start: loroFrom, end: loroFrom + insert.length }, INSERTED)
        if (strayDel) text.unmark({ start: loroFrom, end: loroFrom + insert.length }, DELETED)
      }
    }
    shift += insert.length - (loroTo - loroFrom)
    mutated = true
  })
}

interface TextRun {
  start: number
  end: number
  insAuthor: string | undefined
  insRaw: string | undefined
  delAuthor: string | undefined
  delRaw: string | undefined
}

function textRuns(text: LoroText): TextRun[] {
  const runs: TextRun[] = []
  let pos = 0
  for (const delta of text.toDelta()) {
    if (typeof delta.insert !== "string") continue
    const len = delta.insert.length
    if (len > 0) {
      const insRaw = typeof delta.attributes?.[INSERTED] === "string" ? (delta.attributes[INSERTED] as string) : undefined
      const delRaw = typeof delta.attributes?.[DELETED] === "string" ? (delta.attributes[DELETED] as string) : undefined
      runs.push({
        start: pos,
        end: pos + len,
        insAuthor: parseMark(insRaw)?.author,
        insRaw,
        delAuthor: parseMark(delRaw)?.author,
        delRaw,
      })
    }
    pos += len
  }
  return runs
}

/**
 * Applies a CodeMirror ChangeSet to `text` in suggesting mode (DESIGN.md §5):
 * - Deleting text inside one's own `ins` mark removes it.
 * - Deleting any other text marks it `del` (without overwriting an existing `del`).
 * - Inserting text inserts it with an `ins` mark authored by `author` (extending
 *   an adjacent own `ins` mark naturally, and never inheriting a surrounding `del` mark).
 * - Replacing text marks the old text `del` and inserts the new text after it as `ins`.
 *
 * Returns the desired cursor offset in Loro UTF-16 coordinates if the editor text
 * needs reconciliation (e.g. when deleted text was kept as a `del` mark).
 */
export function applySuggestedChangesToLoro(
  text: LoroText,
  changes: ChangeSet,
  author: string,
  now = Date.now(),
  loroBefore = text.toString(),
  forwardDelete = false,
): number | undefined {
  const useCrlf = loroBefore.includes("\r\n")
  let shift = 0
  let desiredCursor: number | undefined

  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const loroFrom = cmToLoroOffset(loroBefore, fromA) + shift
    const loroTo = cmToLoroOffset(loroBefore, toA) + shift
    let insert = inserted.toString()
    if (useCrlf) insert = insert.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n")

    const operation = loroTo > loroFrom && insert ? { opId: newReviewId() } : {}
    let insertAt = loroFrom
    if (loroTo > loroFrom) {
      const runs = textRuns(text)
      const delVal = encodeMark({ ...operation, id: newReviewId(), author, time: now })
      // Walk overlapping runs from right to left so deleting own `ins` doesn't shift earlier offsets.
      let keptAfterFrom = 0
      const overlaps: { start: number; end: number; ownIns: boolean; hasDel: boolean }[] = []
      for (const r of runs) {
        const s = Math.max(loroFrom, r.start)
        const e = Math.min(loroTo, r.end)
        if (s < e) {
          overlaps.push({
            start: s,
            end: e,
            ownIns: r.insAuthor === author,
            hasDel: r.delRaw !== undefined,
          })
        }
      }
      for (let i = overlaps.length - 1; i >= 0; i--) {
        const seg = overlaps[i]!
        if (seg.ownIns) {
          text.delete(seg.start, seg.end - seg.start)
          shift -= seg.end - seg.start
        } else {
          if (!seg.hasDel) {
            text.mark({ start: seg.start, end: seg.end }, DELETED, delVal)
          }
          keptAfterFrom += seg.end - seg.start
        }
      }
      if (keptAfterFrom > 0) {
        // Place replacement insertion after the kept `del` text; for pure deletion,
        // advance past kept `del` text on forward delete so the caret doesn't get stuck,
        // and place it before the kept `del` text on backward delete.
        insertAt = loroFrom + keptAfterFrom
        desiredCursor = insert.length > 0 ? insertAt + insert.length : forwardDelete ? insertAt : loroFrom
      }
    }

    if (insert.length > 0) {
      // Check if we can extend an immediately preceding own `ins` mark, and whether
      // `insertAt` sits inside a `del` mark (where Loro's rich-text insert would inherit `del`
      // despite `expand: "none"`, because `expand` only governs mark boundaries).
      const beforeRuns = textRuns(text)
      const prevRun = insertAt > 0 ? beforeRuns.find((r) => r.end === insertAt) : undefined
      const nextRun = beforeRuns.find((r) => r.start === insertAt)
      const insideDel =
        beforeRuns.some((r) => r.delRaw !== undefined && r.start < insertAt && insertAt < r.end) ||
        (prevRun?.delRaw !== undefined && nextRun?.delRaw !== undefined)
      const markVal =
        !operation.opId && prevRun?.insAuthor === author && prevRun.insRaw && prevRun.delRaw === undefined
          ? prevRun.insRaw
          : encodeMark({ ...operation, id: newReviewId(), author, time: now })
      text.insert(insertAt, insert)
      if (insideDel) {
        text.unmark({ start: insertAt, end: insertAt + insert.length }, DELETED)
      }
      text.mark({ start: insertAt, end: insertAt + insert.length }, INSERTED, markVal)
      shift += insert.length
      if (desiredCursor !== undefined) desiredCursor = insertAt + insert.length
    }
  })

  return desiredCursor
}

let bindings = 0

export interface BindingOptions {
  /** Existing UndoManager to reuse (resumed on bind, paused on destroy instead of freed). */
  undoManager?: UndoManager
  /** Returns the author ID when suggesting mode is active, or undefined for direct editing. */
  suggesting?: () => string | undefined
  /** Called whenever Loro text or marks change for this file. */
  onChange?: () => void
}

export interface Binding {
  extension: Extension
  undo(view: EditorView): boolean
  redo(view: EditorView): boolean
}

/** Turns the text deltas of a batch into CodeMirror changes for `text`. */
function changesFor(batch: LoroEventBatch, text: LoroText): ChangeSpec[] {
  const changes: ChangeSpec[] = []
  for (const event of batch.events) {
    if (event.target !== text.id || event.diff.type !== "text") continue
    let pos = 0
    for (const delta of event.diff.diff) {
      if (delta.insert !== undefined) changes.push({ from: pos, insert: delta.insert })
      else if (delta.delete !== undefined) {
        changes.push({ from: pos, to: pos + delta.delete })
        pos += delta.delete
      } else if (delta.retain !== undefined) pos += delta.retain
    }
  }
  return changes
}

export function bind(doc: LoroDoc, text: LoroText, options?: BindingOptions): Binding {
  const origin = `cm:${++bindings}`
  const ownedManager = !options?.undoManager
  // File tree changes are not undone from the editor.
  const manager =
    options?.undoManager ??
    new UndoManager(doc, {
      mergeInterval: 600,
      maxUndoSteps: 500,
      excludeOriginPrefixes: [TREE_ORIGIN, "decision", "comment", "boundary"],
    })
  if (manager.isPaused()) manager.resume()
  let view: EditorView | undefined
  let selection: { anchor: Cursor | undefined; head: Cursor | undefined } = { anchor: undefined, head: undefined }

  manager.setOnPush(() => ({ value: null, cursors: [selection.anchor, selection.head].filter((c): c is Cursor => c !== undefined) }))
  manager.setOnPop((_isUndo, value) => {
    const anchor = value.cursors[0]
    const head = value.cursors[1]
    if (!anchor) return
    // The text change of this pop reaches the editor first; then the selection is put back.
    setTimeout(() => {
      if (!view) return
      const length = view.state.doc.length
      const loroNow = text.toString()
      const at = (cursor: Cursor): number => Math.min(loroToCmOffset(loroNow, doc.getCursorPos(cursor)?.offset ?? 0), length)
      const range = EditorSelection.single(at(anchor), head ? at(head) : at(anchor))
      view.dispatch({ selection: range, effects: EditorView.scrollIntoView(range.main, { y: "nearest" }) })
    })
  })

  const plugin = ViewPlugin.define((v) => {
    view = v
    let loroNow = text.toString()
    const unsubscribe = doc.subscribe((batch) => {
      if (batch.by === "local" && batch.origin === origin) return
      const before = loroNow
      loroNow = text.toString()
      if (!before.includes("\r\n") && !loroNow.includes("\r\n")) {
        const changes = changesFor(batch, text)
        if (changes.length > 0) v.dispatch({ changes, annotations: fromLoro.of(true) })
        // A safety net: if the two ever differ in length, take Loro's text whole.
        if (v.state.doc.length !== loroNow.length) {
          v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: loroNow }, annotations: fromLoro.of(true) })
        }
      } else {
        const diff = minimalDiff(v.state.doc.toString(), stripCrlf(loroNow))
        if (diff) v.dispatch({ changes: diff, annotations: fromLoro.of(true) })
      }
      if (batch.events.some((e) => e.target === text.id)) options?.onChange?.()
    })
    return {
      update(update: ViewUpdate): void {
        if (update.docChanged) {
          let wrote = false
          let desiredCursor: number | undefined
          const suggestAuthor = options?.suggesting?.()
          for (const tr of update.transactions) {
            if (!tr.docChanged || tr.annotation(fromLoro)) continue
            if (suggestAuthor) {
              desiredCursor = applySuggestedChangesToLoro(text, tr.changes, suggestAuthor, Date.now(), loroNow, tr.isUserEvent("delete.forward"))
            } else {
              applyChangesToLoro(text, tr.changes, loroNow)
            }
            loroNow = text.toString()
            wrote = true
          }
          if (wrote) {
            doc.commit({ origin })
            if ((suggestAuthor || loroNow.includes("\r\n")) && update.state.doc.toString() !== stripCrlf(loroNow)) {
              const targetCursor = desiredCursor
              queueMicrotask(() => {
                if (!view) return
                const currentLoro = text.toString()
                const diff = minimalDiff(view.state.doc.toString(), stripCrlf(currentLoro))
                if (diff) {
                  const sel =
                    targetCursor !== undefined
                      ? EditorSelection.single(Math.min(loroToCmOffset(currentLoro, targetCursor), stripCrlf(currentLoro).length))
                      : undefined
                  view.dispatch({ changes: diff, ...(sel ? { selection: sel } : {}), annotations: fromLoro.of(true) })
                }
                options?.onChange?.()
              })
            } else {
              queueMicrotask(() => options?.onChange?.())
            }
          }
        }
        if (update.selectionSet || update.docChanged) {
          const main = update.state.selection.main
          selection = {
            anchor: text.getCursor(cmToLoroOffset(loroNow, main.anchor)),
            head: text.getCursor(cmToLoroOffset(loroNow, main.head)),
          }
        }
      },
      destroy(): void {
        unsubscribe()
        if (ownedManager) manager.free()
        else manager.pause()
        view = undefined
      },
    }
  })

  const undo = (view: EditorView): boolean => (!view.state.readOnly && manager.canUndo() && manager.undo(), true)
  const redo = (view: EditorView): boolean => (!view.state.readOnly && manager.canRedo() && manager.redo(), true)
  return {
    extension: [
      plugin,
      keymap.of([
        { key: "Mod-z", run: undo, preventDefault: true },
        { key: "Mod-y", mac: "Mod-Shift-z", run: redo, preventDefault: true },
        { key: "Mod-Shift-z", run: redo, preventDefault: true },
      ]),
    ],
    undo,
    redo,
  }
}
