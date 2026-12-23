import { autocompletion, snippet } from "@codemirror/autocomplete"
import { hoverTooltip } from "@codemirror/view"
import type { CompilerBridge } from "../compiler/bridge"
import { cmToLoroOffset, loroToCmOffset } from "./binding"

export type Intelligence = Pick<CompilerBridge, "query">
export function intelligence(ide: Intelligence, path: string, source: () => string) {
  return [
    autocompletion({
      override: [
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
            filter: false,
            options: r.items.map((item) => ({
              label: item.label,
              detail: item.detail ?? "",
              type: item.kind,
              apply: item.apply?.includes("${") ? snippet(item.apply) : (item.apply ?? item.label),
            })),
          }
        },
      ],
    }),
    hoverTooltip(async (_, pos) => {
      const raw = source()
      const tip = await ide.query({ type: "ide-tooltip", path, offset: cmToLoroOffset(raw, pos) }).catch(() => undefined)
      if (!tip || source() !== raw) return null
      return {
        pos,
        create() {
          const dom = document.createElement(tip.kind === "code" ? "code" : "div")
          dom.textContent = tip.text
          return { dom }
        },
      }
    }),
  ]
}
