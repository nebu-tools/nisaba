/**
 * What Nisaba says to people: a toast, or an announcement for screen readers.
 * Both only where an announcement said that something began: the status has to
 * say that it ended, or it keeps claiming the work goes on. Toasts go to the kit's `Toaster`; announcements are written into
 * two live regions that are in the document from the start.
 */
import { Effect, Layer, Schema } from "effect"
import { Command, Component, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Toaster, ToasterRelay, ToastProvider } from "effect/ui/kit"
import { iconButton } from "./controls"

export class Toast extends Command.Service<Toast>()("nisaba/Toast", {
  args: { id: Schema.String, title: Schema.String, description: Schema.optional(Schema.String), error: Schema.Boolean },
}) {
  static readonly layer = Layer.provideMerge(
    this.toLayer(
      Effect.gen(function* () {
        const toaster = yield* Toaster
        return ({ id, title, description, error }) =>
          toaster.add({
            id,
            title,
            ...(description ? { description } : {}),
            type: error ? "error" : "info",
            timeout: error ? 0 : 6000,
            priority: error ? "high" : "low",
          })
      }),
    ),
    Toaster.layer,
  )
}
export const toast = (title: string, description?: string) =>
  Toast.make({ id: title, title, error: false, ...(description ? { description } : {}) })
/** An error stays until it is dismissed. The same words replace themselves. */
export const failure = (title: string, description?: string) =>
  Toast.make({ id: title, title, error: true, ...(description ? { description } : {}) })

let queue: { text: string; region: string }[] = []
let speaking: ReturnType<typeof setTimeout> | undefined
function speak() {
  const next = queue.shift()
  if (!next) return void (speaking = undefined)
  const node = document.getElementById(next.region)
  if (node) {
    // The same words twice are only spoken twice when the text changes in between.
    node.textContent = ""
    node.textContent = next.text
  }
  speaking = setTimeout(speak, 150)
}
const Announce = Command.make("Announce", { args: { text: Schema.String, assertive: Schema.Boolean } }, ({ text, assertive }) =>
  Effect.sync(() => {
    const region = assertive ? "live-assertive" : "live-polite"
    queue = [...queue.filter((q) => q.text !== text), { text, region }]
    if (!speaking) speaking = setTimeout(speak, 50)
    return Component.noop
  }),
)
export const announce = (text: string) => Announce.make({ text, assertive: false })
export const alertNow = (text: string) => Announce.make({ text, assertive: true })

export const liveRegions = <M>(h: Html.H<M>) =>
  h.div
    .class("sr-only")
    .children(
      h.div.id("live-polite").attrs({ role: "status", "aria-live": "polite", "aria-atomic": "true" }),
      h.div.id("live-assertive").attrs({ role: "alert", "aria-live": "assertive", "aria-atomic": "true" }),
    )

/** The one toast stack, bottom right above the status bar. */
export const withToasts = <M, C extends View.Children<M>>(h: Html.H<M>, content: C) =>
  ToastProvider(h, {
    props: { limit: 2, swipeDirections: ["right"] },
    view: (t) =>
      h.div.class("contents").children(
        ...content,
        ToasterRelay(h, {}),
        t.viewport(h.div.class("fixed bottom-9 max-tablet:bottom-16 right-4 z-50 top-auto left-auto m-0 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2 border-0 bg-transparent p-0")).children(
          t.toasts.map((toast) =>
            t
              .root({ element: h.div.class("toast flex items-start gap-2 rounded-note bg-ink px-3 py-2 text-surface shadow-float"), toast })
              .children(
                h.div.class("min-w-0 flex-1 break-words").children(
                  t.title({ element: h.p.class("font-bold"), toast }).children(toast.title),
                  toast.description !== undefined &&
                    t.description({ element: h.p.class("text-note"), toast }).children(toast.description),
                ),
                t.close({ element: iconButton(h, { icon: "close", label: "Dismiss", inverse: true }), toast }),
              ),
          ),
        ),
      ),
  })
