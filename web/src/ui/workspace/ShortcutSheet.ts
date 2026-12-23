/** Every key in one place, read from the same table the keyboard uses. */
import type { Html } from "effect/ui/html"
import { dialog } from "../shared/controls"
import { availableCommands, type CommandAccess, keyLabel, noteKeys, paperKeys, type Group } from "./commands"

const groups: readonly Group[] = ["Go to", "View", "Review", "Write", "Project"]
export const shortcutSheet = <M>(h: Html.H<M>, onClose: M, access: CommandAccess) => {
  const commands = availableCommands(access)
  const table = (title: string, rows: readonly (readonly [string, string])[]) =>
    rows.length > 0 && h.section.key(title).class("break-inside-avoid pb-4 last:pb-0").children(
      h.h3.class("pb-1 font-bold").children(title),
      h.dl.class("grid grid-cols-[minmax(0,1fr)_auto] gap-x-4").children(
        rows.flatMap(([keys, label]) => [
          h.dt.class("border-t border-line py-1").children(label),
          h.dd.class("border-t border-line py-1 text-right whitespace-nowrap text-ink-2").children(h.kbd.class("font-ui").children(keys)),
        ]),
      ),
    )
  return dialog(h, {
    key: "shortcuts",
    title: "All shortcuts",
    width: "wide",
    onClose,
    body: [
      h.div
        .class("scroll-p-2 gap-8 rounded-control p-1 pr-3 focus-visible:-outline-offset-2 tablet:columns-2")
        .attrs({ tabindex: "0", role: "region", "aria-label": "Shortcuts" })
        .children(
          groups.map((g) =>
            table(
              g,
              commands.flatMap((c) => (c.group === g && c.keys ? [[keyLabel(c.keys), c.label] as const] : [])),
            ),
          ),
          table("On a note", noteKeys(access)),
          table("On the paper", paperKeys),
          table("In the source", [
            [keyLabel("Mod+F"), "Find"],
            ["Escape, then Tab", "Leave the source"],
            ...(access.commentable ? [[keyLabel("Mod+Z"), "Undo your last change"] as const] : []),
          ]),
        ),
    ],
  })
}
