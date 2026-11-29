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
 * UTF-16 offsets, so they need no conversion.
 */
import { Annotation, EditorSelection, type ChangeSpec, type Extension } from "@codemirror/state"
import { EditorView, ViewPlugin, keymap, type ViewUpdate } from "@codemirror/view"
import { UndoManager, type Cursor, type LoroDoc, type LoroEventBatch, type LoroText } from "loro-crdt"
import { TREE_ORIGIN } from "../sync/files"

/** Marks a transaction that brings a change from Loro into the editor. */
export const fromLoro = Annotation.define<boolean>()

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
      const at = (cursor: Cursor): number => Math.min(doc.getCursorPos(cursor)?.offset ?? 0, length)
      const range = EditorSelection.single(at(anchor), head ? at(head) : at(anchor))
      view.dispatch({ selection: range, effects: EditorView.scrollIntoView(range.main, { y: "nearest" }) })
    })
  })

  const plugin = ViewPlugin.define((v) => {
    view = v
    const unsubscribe = doc.subscribe((batch) => {
      if (batch.by === "local" && batch.origin === origin) return
      const changes = changesFor(batch, text)
      if (changes.length > 0) v.dispatch({ changes, annotations: fromLoro.of(true) })
      // A safety net: if the two ever differ in length, take Loro's text whole.
      if (v.state.doc.length !== text.length) {
        v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text.toString() }, annotations: fromLoro.of(true) })
      }
    })
    return {
      update(update: ViewUpdate): void {
        if (update.selectionSet || update.docChanged) {
          const main = update.state.selection.main
          selection = { anchor: text.getCursor(main.anchor), head: text.getCursor(main.head) }
        }
        if (!update.docChanged) return
        let wrote = false
        for (const tr of update.transactions) {
          if (!tr.docChanged || tr.annotation(fromLoro)) continue
          let shift = 0
          tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
            const insert = inserted.toString()
            if (toA > fromA) text.delete(fromA + shift, toA - fromA)
            if (insert.length > 0) text.insert(fromA + shift, insert)
            shift += insert.length - (toA - fromA)
          })
          wrote = true
        }
        if (wrote) doc.commit({ origin })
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
