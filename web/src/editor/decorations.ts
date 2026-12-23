import { StateEffect, StateField } from "@codemirror/state"
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view"
export const linked = StateEffect.define<{ from: number; to: number } | undefined>()
export const links = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const e of tr.effects)
      if (e.is(linked)) {
        if (!e.value) return Decoration.none
        const { from, to } = e.value
        const lines = [Decoration.line({ class: "cm-linked-line" }).range(tr.state.doc.lineAt(from).from)]
        if (to > from) lines.push(Decoration.mark({ class: "cm-linked" }).range(from, to))
        return Decoration.set(lines, true)
      }
    return tr.docChanged ? Decoration.none : value
  },
  provide: (f) => EditorView.decorations.from(f),
})
export const reviewStyle = EditorView.theme({
  ".cm-linked-line": { boxShadow: "inset 4px 0 var(--color-accent)" },
  ".cm-linked": { background: "var(--color-sync-soft)" },
  ".cm-sug-ins": { color: "var(--color-ins)", background: "var(--color-ins-soft)", textDecoration: "underline" },
  ".cm-sug-del": { color: "var(--color-del)", background: "var(--color-del-soft)", textDecoration: "line-through" },
  ".cm-comment-anchor": { borderBottom: "2px solid var(--color-comment-line)" },
  ".cm-comment-active": { background: "var(--color-active)" },
  ".cm-problem-error": { textDecoration: "underline wavy var(--color-del)" },
  ".cm-problem-warning": { textDecoration: "underline wavy var(--color-comment-line)" },
})
