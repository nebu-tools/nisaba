/** What the desk tells the interface while it scrolls, resizes and is pressed: only when something changed. */
import { attachment } from "../../editor/mount"
import type { StudioSession } from "../../workspace/session"

export type Paper = StudioSession["paper"]
export type WatchEvent =
  | { readonly type: "paper"; readonly paper: Paper }
  | { readonly type: "pressed"; readonly down: boolean }
  | { readonly type: "key"; readonly does: PaperKey }
  | { readonly type: "wheel"; readonly by: number; readonly y: number }

export type PaperKey = "in" | "out" | "width" | "page"
const paperKeys: Readonly<Record<string, PaperKey>> = { "+": "in", "=": "in", "-": "out", "0": "width", g: "page", G: "page" }
/** Text fields and open menus take these keys themselves, and a note has keys of its own. */
const busy = "input,textarea,select,[contenteditable=true],[data-note-id],[role=dialog],[role=alertdialog],[role=menu],[role=listbox]"
type Press = Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "isComposing" | "defaultPrevented">
/** What a bare key does to the pages while the focus is on `at`, anywhere in the desk. */
export const paperKeyOf = (k: Press, at: Pick<Element, "closest">): PaperKey | undefined =>
  k.defaultPrevented || k.isComposing || k.ctrlKey || k.metaKey || k.altKey || at.closest(busy) ? undefined : paperKeys[k.key]

const create = (studio: StudioSession) =>
  attachment<WatchEvent>("DeskWatch", (node, emit) => {
    const stop = new AbortController()
    const { signal } = stop
    let frame = 0,
      last = ""
    const measure = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        // A hidden desk has no size; what was known stays true until it is shown again.
        if (!node.clientWidth) return
        const { paper } = studio
        const now = [paper.page, paper.count, Math.round(paper.scale * 100), Math.round(paper.fitPage * 100)].join()
        if (now !== last) emit({ type: "paper", paper })
        last = now
      })
    }
    const inside = (e: Event) => e.target instanceof Element && !!e.target.closest("[data-selection-bar]")
    node.addEventListener("scroll", measure, { signal, capture: true, passive: true })
    document.addEventListener("pointerdown", (e) => !inside(e) && emit({ type: "pressed", down: true }), { signal, capture: true })
    for (const up of ["pointerup", "pointercancel"] as const)
      document.addEventListener(up, () => emit({ type: "pressed", down: false }), { signal, capture: true })
    // The toolbar stands beside this node, and its buttons keep the focus after a click.
    document.addEventListener(
      "keydown",
      (e) => {
        const does = e.target instanceof Element && node.parentElement?.contains(e.target) ? paperKeyOf(e, e.target) : undefined
        if (does) emit({ type: "key", does })
      },
      { signal },
    )
    node.addEventListener(
      "wheel",
      (e) => {
        if (!e.ctrlKey || !(e.target as Element).closest("[data-paper-lane]")) return
        e.preventDefault()
        emit({ type: "wheel", by: Math.exp(-e.deltaY / 300), y: e.clientY })
      },
      { signal, passive: false },
    )
    const size = new ResizeObserver(measure)
    size.observe(node)
    const off = studio.subscribe((e) => {
      if (e.type === "pages") measure()
    })
    measure()
    return {
      update: measure,
      destroy: () => {
        stop.abort()
        size.disconnect()
        off()
        cancelAnimationFrame(frame)
      },
    }
  })
const made = new WeakMap<StudioSession, ReturnType<typeof create>>()
export function deskWatch(studio: StudioSession) {
  let mount = made.get(studio)
  if (!mount) made.set(studio, (mount = create(studio)))
  return mount
}
