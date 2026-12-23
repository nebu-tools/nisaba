/** The few things that need the document itself: focus across components, and the clipboard. */
import { Effect, Schema } from "effect"
import { Command, Component } from "effect/ui"

const paint = Effect.callback<void>((resume) => {
  requestAnimationFrame(() => requestAnimationFrame(() => resume(Effect.void)))
})
const Focus = Command.make("FocusOn", { args: { selector: Schema.String }, mode: "switch" }, ({ selector }) =>
  paint.pipe(
    Effect.map(() => {
      for (const one of selector.split("|")) {
        const node = document.querySelector<HTMLElement>(one)
        if (node && node.getClientRects().length) {
          node.focus()
          break
        }
      }
      return Component.noop
    }),
  ),
)
/** Focuses the first visible match after the next paint. `|` separates fallbacks. */
export const focusOn = (selector: string) => Focus.make({ selector })

/** How long a view may take to settle after something in it closed: a menu fading out, a paper drawn again. */
const SETTLE_MS = 500
/**
 * Where a returning focus goes next. `wanted` are the places that are there now, best first; `now` is where the focus
 * is, or nothing when it is lost; `placed` is where it was last put. "moved" means a person took it elsewhere.
 */
export function returning<T>(wanted: readonly (T | undefined)[], now: T | undefined, placed: T | undefined): T | "stay" | "moved" {
  if (placed !== undefined && now !== undefined && now !== placed) return "moved"
  const best = wanted.find((w) => w !== undefined)
  return best === undefined || best === now ? "stay" : best
}
const Hold = Command.make("HoldFocus", { args: { selector: Schema.String }, mode: "switch" }, ({ selector }) =>
  paint.pipe(
    Effect.andThen(
      Effect.promise(async (signal) => {
        let placed: HTMLElement | undefined
        for (const end = performance.now() + SETTLE_MS; performance.now() < end && !signal.aborted; await painted()) {
          const wanted = selector.split("|").map((one) => {
            const node = document.querySelector<HTMLElement>(one)
            return node?.getClientRects().length ? node : undefined
          })
          const active = document.activeElement
          const now = active instanceof HTMLElement && active !== document.body ? active : undefined
          const next = returning(wanted, now, placed)
          if (next === "moved") break
          if (next === "stay") {
            placed ??= now && wanted.includes(now) ? now : undefined
            continue
          }
          next.focus()
          placed = next
        }
        return Component.noop
      }),
    ),
  ),
)
/**
 * Gives the focus back to where work began, and keeps it there while the view settles. What closes may still take the
 * focus and vanish with it, and the best place may only come back a few frames later. `|` separates fallbacks.
 */
export const holdFocus = (selector: string) => Hold.make({ selector })

const Lost = Command.make("FocusIfLost", { args: { selector: Schema.String }, mode: "switch" }, ({ selector }) =>
  paint.pipe(
    Effect.map(() => {
      const now = document.activeElement
      if (!now || now === document.body || now.closest(popups)) document.querySelector<HTMLElement>(selector)?.focus()
      return Component.noop
    }),
  ),
)
/** Focuses something only when the focus would otherwise be nowhere. */
export const focusIfLost = (selector: string) => Lost.make({ selector })

const popups = "[role=dialog],[role=menu],[role=alertdialog],[role=listbox]"
let origin: Element | null = null
/** Where the person last was on the page itself. A menu that opens a dialog is gone by the time the dialog closes. */
let place: Element | null = null
if (typeof document !== "undefined")
  document.addEventListener("focusin", (e) => {
    if (e.target instanceof Element && !e.target.closest(popups)) place = e.target
  })
const Remember = Command.make("RememberFocus", {}, () =>
  Effect.sync(() => {
    // Opening one dialog from another keeps the first place to return to.
    if (!origin?.isConnected || !document.activeElement?.closest("[role=dialog],[role=alertdialog]")) origin = place
    return Component.noop
  }),
)
const Return = Command.make("ReturnFocus", { args: { fallback: Schema.String } }, ({ fallback }) =>
  paint.pipe(
    Effect.map(() => {
      const target = origin?.isConnected && origin !== document.body ? (origin as HTMLElement) : document.querySelector<HTMLElement>(fallback)
      origin = null
      target?.focus()
      return Component.noop
    }),
  ),
)
export const rememberFocus = () => Remember.make()
export const returnFocus = (fallback = "h1") => Return.make({ fallback })

/** Copies text. Resolves false where the clipboard is not available, such as on plain HTTP. */
export const copyText = (text: string) =>
  Effect.promise(async () => {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      const area = document.createElement("textarea")
      area.value = text
      area.style.position = "fixed"
      const host = document.querySelector("[role=dialog]") ?? document.body
      const back = document.activeElement as HTMLElement | null
      host.append(area)
      area.select()
      const done = document.execCommand("copy")
      area.remove()
      back?.focus()
      return done
    }
  })

/** Brings a note's passage to the upper third, unless it is already well in view. */
const Passage = Command.make("ShowPassage", { args: { ids: Schema.Array(Schema.String) }, mode: "switch" }, ({ ids }) =>
  paint.pipe(
    Effect.map(() => {
      const scroll = document.querySelector<HTMLElement>("[data-desk]")
      for (const id of ids)
        for (const mark of scroll?.querySelectorAll<HTMLElement>(`[data-mark="${CSS.escape(id)}"]`) ?? []) {
          const box = mark.getBoundingClientRect()
          if (!box.height) continue
          const view = scroll!.getBoundingClientRect()
          if (box.top > view.top + view.height * 0.12 && box.bottom < view.bottom - view.height * 0.18) return Component.noop
          const by = box.top - view.top - view.height * 0.35
          const calm = matchMedia("(prefers-reduced-motion: reduce)").matches || Math.abs(by) > view.height * 1.5
          scroll!.scrollBy({ top: by, behavior: calm ? "auto" : "smooth" })
          return Component.noop
        }
      return Component.noop
    }),
  ),
)
export const showPassage = (ids: readonly string[]) => Passage.make({ ids })

const Await = Command.make("FocusWhenThere", { args: { selector: Schema.String }, mode: "switch" }, ({ selector }) =>
  Effect.promise(async () => {
    const from = document.activeElement
    for (const end = Date.now() + 5000; Date.now() < end; ) {
      // A person who has moved on meanwhile is not pulled back.
      const now = document.activeElement
      if (now && now !== from && now !== document.body) break
      const node = document.querySelector<HTMLElement>(selector)
      if (node?.getClientRects().length) {
        node.focus()
        break
      }
      await new Promise((done) => setTimeout(done, 50))
    }
    return Component.noop
  }),
)
/** Focuses something that is still being made, such as the first heading of a paper that is being read. */
export const focusWhenThere = (selector: string) => Await.make({ selector })
/** Resolves once what was just drawn is on the page. */
export const painted = () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
