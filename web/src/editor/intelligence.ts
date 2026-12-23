import { autocompletion, snippet, type CompletionSource } from "@codemirror/autocomplete"
import { hoverTooltip } from "@codemirror/view"
import type { CompilerBridge } from "../compiler/bridge"
import { cmToLoroOffset, loroToCmOffset } from "./binding"

/** What can be typed on without asking again: the start of the word stays where it was. */
const word = /^[\p{L}\p{N}_-]*$/u

export type Intelligence = Pick<CompilerBridge, "query">
/** Asks the typesetter what fits at the cursor. */
export const completionSource =
  (ide: Intelligence, path: string, source: () => string): CompletionSource =>
  async (context) => {
    const raw = source()
    const controller = new AbortController()
    context.addEventListener("abort", () => controller.abort(), { onDocChange: true })
    const r = await ide
      .query({ type: "ide-complete", path, explicit: context.explicit, offset: cmToLoroOffset(raw, context.pos) }, controller.signal)
      .catch(() => undefined)
    if (!r || context.aborted || source() !== raw) return null
    return {
      from: loroToCmOffset(raw, r.replace_from),
      to: loroToCmOffset(raw, r.replace_to),
      // The answer lists everything that fits the place; the editor narrows it to what is typed, also between two answers.
      validFor: word,
      options: r.items.map((item) => ({
        label: item.label,
        detail: item.detail ?? "",
        type: item.kind,
        apply: item.apply?.includes("${") ? snippet(item.apply) : (item.apply ?? item.label),
      })),
    }
  }
export function intelligence(ide: Intelligence, path: string, source: () => string) {
  return [
    autocompletion({ override: [completionSource(ide, path, source)] }),
    hoverTooltip(async (_, pos) => {
      const raw = source()
      const tip = await ide.query({ type: "ide-tooltip", path, offset: cmToLoroOffset(raw, pos) }).catch(() => undefined)
      if (!tip || source() !== raw) return null
      return {
        pos,
        create() {
          const dom = document.createElement("div")
          dom.className = "cm-problem-tip"
          if (tip.kind === "code") {
            const code = document.createElement("code")
            code.className = "font-source whitespace-pre-wrap"
            code.textContent = tip.text
            dom.append(code)
          } else {
            dom.textContent = tip.text
          }
          return { dom }
        },
      }
    }),
  ]
}
