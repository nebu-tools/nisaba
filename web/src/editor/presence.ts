import { StateEffect, StateField, type Extension } from "@codemirror/state"
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view"
import type { RemoteCursor } from "../sync/presence"
export type { RemoteCursor } from "../sync/presence"
class Caret extends WidgetType {
  constructor(
    private readonly name: string,
    private readonly color: number,
    private readonly at: number,
  ) {
    super()
  }
  override eq(other: Caret): boolean {
    // A caret that moved is drawn anew, which shows its name again for a moment.
    return other.at === this.at && other.name === this.name && other.color === this.color
  }
  toDOM(view: EditorView): HTMLElement {
    const caret = document.createElement("span")
    caret.className = `cm-remote-caret who-${this.color}`
    caret.setAttribute("aria-hidden", "true")
    const label = document.createElement("span")
    label.className = "cm-remote-name"
    label.setAttribute("aria-hidden", "true")
    label.dataset.name = this.name
    caret.append(label)
    // A name that would run past the right edge of the text hangs to the left of its caret.
    view.requestMeasure({
      read: () => label.getBoundingClientRect().right > view.scrollDOM.getBoundingClientRect().right,
      write: (past) => label.classList.toggle("cm-remote-name-left", past),
    })
    return caret
  }
  override ignoreEvent(): boolean {
    return true
  }
}

const setCursors = StateEffect.define<RemoteCursor[]>()

const field = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (!effect.is(setCursors)) continue
      const len = tr.state.doc.length
      const marks = effect.value.flatMap((c) => {
        const anchor = Math.min(Math.max(0, c.anchor), len)
        const head = Math.min(Math.max(0, c.head), len)
        const from = Math.min(anchor, head)
        const to = Math.max(anchor, head)
        const caret = Decoration.widget({ widget: new Caret(c.name, c.color, head), side: 1 }).range(head)
        return from === to ? [caret] : [Decoration.mark({ class: `cm-remote-selection who-${c.color}` }).range(from, to), caret]
      })
      return Decoration.set(marks, true)
    }
    return tr.docChanged ? value.map(tr.changes) : value
  },
  provide: (f) => EditorView.decorations.from(f),
})

export const remoteCursors: Extension = field

/** Shows these cursors in `view`. */
export function showCursors(view: EditorView, cursors: RemoteCursor[]): void {
  view.dispatch({ effects: setCursors.of(cursors) })
}
