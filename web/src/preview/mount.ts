import { attachment, type Attachment } from "../editor/mount"
import type { DeskNodes } from "./desk"
export function deskMount<E>(attach: (nodes: DeskNodes, emit: (event: E) => void) => Attachment) {
  return attachment<E>("ReviewDesk", (scroll, emit) => {
    function required<T extends Element>(selector: string) {
      const element = scroll.querySelector<T>(selector)
      if (!element) throw Error("Missing desk element " + selector)
      return element
    }
    return attach(
      {
        scroll,
        scene: required<HTMLElement>("[data-scene]"),
        paperLane: required<HTMLElement>("[data-paper-lane]"),
        noteLane: required<HTMLElement>("[data-note-lane]"),
        tie: required<SVGSVGElement>("[data-tie]"),
      },
      emit,
    )
  })
}
