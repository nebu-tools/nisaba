/** A line across the window for the moments when work is at risk. It says what to do and keeps the text safe. */
import type { Html } from "effect/ui/html"
import type { View } from "effect/ui"
import { button } from "../shared/controls"
import type { Snapshot } from "./notes"
import { saveDot } from "./SaveState"

type Status = Snapshot["status"]
export interface Strip {
  readonly bad: boolean
  readonly text: string
  readonly action: "retry" | "sign-in" | "reload" | undefined
}
export function stripOf(status: Status, late: boolean, unsent: boolean): Strip | undefined {
  const { link, demoted } = status
  if (link.kind === "ended") {
    const lost = unsent ? " Your last changes are not saved." : ""
    switch (link.why) {
      case "signed-out":
        return { bad: true, text: "You are signed out." + lost, action: "sign-in" }
      case "removed":
        return undefined
      case "full":
        return { bad: true, text: "The project is full." + (lost || " Delete files you do not need."), action: "reload" }
      case "replaced":
        return { bad: true, text: "Someone replaced this project with an archive." + lost, action: "reload" }
      case "updated":
        return { bad: true, text: "Nisaba was updated. Reload the page to go on." + lost, action: "reload" }
      case "failed":
        return { bad: true, text: (link.reason || "The connection failed.") + lost, action: "reload" }
    }
  }
  if (demoted && unsent) return { bad: true, text: "You can no longer edit this project. Your last changes are not saved.", action: undefined }
  if (link.kind === "reconnecting" && late)
    return { bad: false, text: "The server cannot be reached." + (unsent ? " Keep this tab open: your last changes are not sent yet." : ""), action: "retry" }
  return undefined
}
export const connectionStrip = <M>(h: Html.H<M>, strip: Strip, on: { unsent: boolean; retry: M; reload: M; download: M }): View.Content<M, any> =>
  h.div
    .class("flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-3 py-1.5", strip.bad ? "bg-bad-soft" : "bg-warn-soft")
    .children(
      saveDot(h, strip.bad ? "bad" : "offline"),
      h.p.class("min-w-0 flex-1").children(strip.text),
      on.unsent && button(h, { label: "Download my unsent text", icon: "download", small: true, onPress: on.download }),
      strip.action === "retry" && button(h, { label: "Try now", small: true, onPress: on.retry }),
      strip.action === "sign-in" && button(h, { label: "Sign in again", small: true, onPress: on.reload }),
      strip.action === "reload" && button(h, { label: "Reload the page", small: true, onPress: on.reload }),
    )
