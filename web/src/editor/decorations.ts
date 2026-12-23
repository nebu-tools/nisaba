import { StateEffect, StateField } from "@codemirror/state"
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view"
export const linked = StateEffect.define<{ from: number; to: number } | undefined>()
export const links = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const e of tr.effects)
      if (e.is(linked)) {
        if (!e.value) return Decoration.none
        const len = tr.state.doc.length
        const from = Math.min(Math.max(0, e.value.from), len)
        const to = Math.min(Math.max(from, e.value.to), len)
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
  ".cm-linked": { background: "color-mix(in srgb, var(--color-sync-soft) 55%, transparent)" },
  ".cm-sug-ins": { color: "var(--color-ins)", background: "color-mix(in srgb, var(--color-ins-soft) 55%, transparent)", textDecoration: "underline" },
  ".cm-sug-del": { color: "var(--color-del)", background: "color-mix(in srgb, var(--color-del-soft) 55%, transparent)", textDecoration: "line-through" },
  ".cm-comment-anchor": { borderBottom: "2px solid var(--color-comment-line)" },
  ".cm-comment-active": { background: "color-mix(in srgb, var(--color-active) 55%, transparent)" },
  ".cm-problem-error": { textDecoration: "underline wavy var(--color-del)" },
  ".cm-problem-warning": { textDecoration: "underline wavy var(--color-comment-line)" },
})
