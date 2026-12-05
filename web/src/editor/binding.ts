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

/** Applies a CodeMirror ChangeSet to `text`, preserving CRLF offsets and line endings. */
export function applyChangesToLoro(text: LoroText, changes: ChangeSet): void {
  const loroBefore = text.toString()
  const useCrlf = loroBefore.includes("\r\n")
  let shift = 0
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const loroFrom = cmToLoroOffset(loroBefore, fromA) + shift
    const loroTo = cmToLoroOffset(loroBefore, toA) + shift
    let insert = inserted.toString()
    if (useCrlf) insert = insert.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n")
    if (loroTo > loroFrom) text.delete(loroFrom, loroTo - loroFrom)
    if (insert.length > 0) text.insert(loroFrom, insert)
    shift += insert.length - (loroTo - loroFrom)
  })
}

let bindings = 0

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

export function bind(doc: LoroDoc, text: LoroText): Binding {
  const origin = `cm:${++bindings}`
  // File tree changes are not undone from the editor.
  const manager = new UndoManager(doc, { mergeInterval: 600, maxUndoSteps: 500, excludeOriginPrefixes: [TREE_ORIGIN] })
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
    let hasCrlf = text.toString().includes("\r\n")
    const unsubscribe = doc.subscribe((batch) => {
      if (batch.by === "local" && batch.origin === origin) return
      const loroAfter = text.toString()
      const afterHasCrlf = loroAfter.includes("\r\n")
      if (!hasCrlf && !afterHasCrlf) {
        const changes = changesFor(batch, text)
        if (changes.length > 0) v.dispatch({ changes, annotations: fromLoro.of(true) })
        // A safety net: if the two ever differ in length, take Loro's text whole.
        if (v.state.doc.length !== loroAfter.length) {
          v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: loroAfter }, annotations: fromLoro.of(true) })
        }
      } else {
        const diff = minimalDiff(v.state.doc.toString(), stripCrlf(loroAfter))
        if (diff) v.dispatch({ changes: diff, annotations: fromLoro.of(true) })
      }
      hasCrlf = afterHasCrlf
    })
    return {
      update(update: ViewUpdate): void {
        if (update.docChanged) {
          let wrote = false
          for (const tr of update.transactions) {
            if (!tr.docChanged || tr.annotation(fromLoro)) continue
            applyChangesToLoro(text, tr.changes)
            wrote = true
          }
          if (wrote) {
            doc.commit({ origin })
            const loroNow = text.toString()
            hasCrlf = loroNow.includes("\r\n")
            const expectedCm = stripCrlf(loroNow)
            if (update.state.doc.toString() !== expectedCm) {
              queueMicrotask(() => {
                if (!view) return
                const diff = minimalDiff(view.state.doc.toString(), stripCrlf(text.toString()))
                if (diff) view.dispatch({ changes: diff, annotations: fromLoro.of(true) })
              })
            }
          }
        }
        if (update.selectionSet || update.docChanged) {
          const loroNow = text.toString()
          const main = update.state.selection.main
          selection = {
            anchor: text.getCursor(cmToLoroOffset(loroNow, main.anchor)),
            head: text.getCursor(cmToLoroOffset(loroNow, main.head)),
          }
        }
      },
      destroy(): void {
        unsubscribe()
        manager.free()
        view = undefined
      },
    }
  })

  const undo = (): boolean => (manager.canUndo() && manager.undo(), true)
  const redo = (): boolean => (manager.canRedo() && manager.redo(), true)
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
