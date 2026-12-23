/** Says truthfully whether the work is on the server, and what to do when it is not. */
import { Effect, Schema, Stream } from "effect"
import { Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Popover } from "effect/ui/kit"
import type { StudioSession } from "../../workspace/session"
import { act } from "../shared/act"
import { button, popup } from "../shared/controls"
import { clock } from "../shared/format"
import { alertNow, announce, failure } from "../shared/notifications"
import { opaque } from "../shared/opaque"
import { onCommand } from "./commands"
import type { Snapshot } from "./notes"

type Status = Snapshot["status"]
export type SaveKind = "opening" | "saved" | "saving" | "offline" | "bad"
export interface Save {
  readonly kind: SaveKind
  readonly label: string
}
const ended = {
  "signed-out": "Not saved. Sign in again",
  removed: "Not saved. You no longer have access",
  full: "Not saved. The project is full",
  failed: "Not saved. Reload the page",
  updated: "Not saved. Reload to use the new version",
  replaced: "Not saved. The project was replaced",
} as const
export function saveOf(status: Status): Save {
  const { link, changes, demoted } = status
  if (link.kind === "ended") return { kind: "bad", label: changes === "saved" ? ended[link.why].replace("Not saved. ", "") : ended[link.why] }
  if (demoted && changes === "unsent") return { kind: "bad", label: "Not saved. You can no longer edit this" }
  if (link.kind === "reconnecting") return { kind: "offline", label: changes === "saved" || changes === "unknown" ? "Reconnecting" : "Reconnecting. Your last changes are not sent" }
  if (changes === "unknown") return { kind: "opening", label: "Opening" }
  return changes === "saved" ? { kind: "saved", label: "Saved" } : { kind: "saving", label: "Saving…" }
}
const dots: Record<SaveKind, string> = {
  opening: "rounded-full bg-ink-3",
  saved: "rounded-full bg-ok",
  saving: "rounded-full bg-ink-3",
  offline: "rounded-full border-2 border-warn",
  bad: "bg-bad",
}
export const saveDot = <M>(h: Html.H<M>, kind: SaveKind) => h.span.class("save-dot size-2.5 shrink-0", dots[kind]).attr("aria-hidden", "true")

const Message = UiSchema.TaggedEnum({
  Settled: { kind: Schema.Literals(["opening", "saved", "saving", "offline", "bad"]), label: Schema.String },
  Late: {},
  Panel: { open: Schema.Boolean },
  Say: {},
  Retry: {},
  Download: {},
  Failed: { message: Schema.String },
})
/** Waits before it says "Saving…", so a keystroke never makes it blink; everything else is said at once. */
const settle = (save: Save) =>
  Subscription.make("save-state", [save.kind, save.label], () =>
    Stream.fromEffect(Effect.sleep(save.kind === "saving" ? 400 : 0).pipe(Effect.as(Message.Settled(save)))),
  )
const late = Subscription.make("offline-for-long", null, () => Stream.fromEffect(Effect.sleep("10 seconds").pipe(Effect.as(Message.Late()))))

export const SaveState = Html.component({
  name: "SaveState",
  props: Schema.Struct({ studio: opaque<StudioSession>("Studio"), snap: opaque<Snapshot>("Snapshot"), compact: Schema.Boolean }),
  model: Schema.Struct({
    kind: Schema.Literals(["opening", "saved", "saving", "offline", "bad"]),
    label: Schema.String,
    at: Schema.NullOr(Schema.Number),
    late: Schema.Boolean,
    open: Schema.Boolean,
  }),
  message: Message,
  events: UiSchema.TaggedEnum({ Late: { late: Schema.Boolean } }),
}).make({
  init: () => ({ kind: "opening", label: "Opening", at: null, late: false, open: false }),
  subscriptions: ({ props }) => {
    const save = saveOf(props.snap.status)
    return [settle(save), ...(save.kind === "offline" ? [late] : []), onCommand({ "save-state": Message.Say() })]
  },
  update: {
    Settled: ($, { kind, label }) => {
      const was = $.model
      const next = $.evolve({ kind, label, late: kind === "offline" && was.late, ...(kind === "saved" ? { at: Date.now() } : {}) })
      const over = was.late && kind !== "offline" ? next.emit({ _tag: "Late", late: false }) : next
      if (kind === "bad" && was.kind !== "bad") return over.run(alertNow(label + "."))
      return was.late && kind === "saved" ? over.run(announce("Saved.")) : over
    },
    Late: ($) => {
      const kept = $.props.studio.unsent
      return $.evolve({ late: true })
        .emit({ _tag: "Late", late: true })
        .run(announce(kept ? "Reconnecting. Your last changes are not sent. Keep this tab open." : "Reconnecting."))
    },
    Panel: ($, { open }) => $.evolve({ open }),
    // The words of this moment, not those on screen, which wait before they change.
    Say: ($) => $.evolve({}).run(announce(saveOf($.props.snap.status).label.replace(/…$/, "") + ".")),
    Retry: ($) => $.evolve({}).run(act("Retry", () => $.props.studio.retry(), () => Message.Panel({ open: true }), (message) => Message.Failed({ message }))),
    Download: ($) => $.evolve({}).run(act("Recovery", () => $.props.studio.recovery(), () => Message.Panel({ open: false }), (message) => Message.Failed({ message }))),
    Failed: ($, { message }) => $.evolve({}).run(failure(message)),
  },
  view: (h, m) => {
    const { studio, snap, compact } = h.props
    const { link } = snap.status
    return Popover(h, {
      key: "save",
      props: { open: m.open, side: "bottom", align: "start", sideOffset: 6 },
      onEmit: { RequestedOpen: () => Message.Panel({ open: true }), RequestedClose: () => Message.Panel({ open: false }), Settled: () => undefined },
      view: (p) =>
        h.div.class("inline-flex min-w-0").children(
          p
            .trigger({
              element: h.button
                .class("inline-flex h-7 min-w-7 cursor-default items-center justify-center gap-1.5 rounded-control px-2 hover:bg-sunken pointer-coarse:h-11", m.kind === "bad" && "font-bold text-bad")
                .attrs({ id: "save-state", "aria-label": `${m.label}, save state`, title: "Save state (Ctrl+S says it aloud)" }),
            })
            .children(saveDot(h, m.kind), h.span.class("truncate", compact && (m.kind === "saved" || m.kind === "saving") && "sr-only").children(m.label)),
          p.portal(h.div)?.children(
            p.positioner(h.div.class("m-0 overflow-visible border-0 bg-transparent p-0")).children(
              p.popup(h.div.class(popup, "flex w-72 flex-col gap-2 p-3")).children(
                p.title(h.h2.class("font-bold")).children(m.label),
                h.p.class("text-ink-2").children(
                  link.kind === "ended"
                    ? link.reason
                    : link.kind === "reconnecting"
                      ? "The server cannot be reached. Nisaba tries again by itself."
                      : "Every change is sent to the server as you make it.",
                ),
                m.at !== null && h.p.class("text-note text-ink-2").children(`Last known to be saved at ${clock(m.at)}.`),
                h.div.class("flex flex-wrap gap-2 empty:hidden").children(
                  link.kind === "reconnecting" && button(h, { label: "Try now", small: true, onPress: Message.Retry() }),
                  studio.unsent && link.kind !== "live" && button(h, { label: "Download my unsent text", icon: "download", small: true, onPress: Message.Download() }),
                ),
              ),
            ),
          ),
        ),
    })
  },
})
