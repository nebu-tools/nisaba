/** 16px line icons in `currentColor`. Always decorative: the control around one carries the name. */
import type { Html } from "effect/ui/html"

const paths = {
  back: ["M10 3 5 8l5 5"],
  next: ["M6 3l5 5-5 5"],
  up: ["M3 10l5-5 5 5"],
  down: ["M3 6l5 5 5-5"],
  undo: ["M6 4L3 7l3 3", "M3 7h6.5a3.5 3.5 0 0 1 0 7H7"],
  close: ["M4 4l8 8", "M12 4l-8 8"],
  check: ["M3 8.5 6.5 12 13 4.5"],
  more: ["M3.5 8h.01", "M8 8h.01", "M12.5 8h.01"],
  search: ["M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9", "M10.5 10.5 14 14"],
  source: ["M5.5 4 1.5 8l4 4", "M10.5 4l4 4-4 4"],
  command: ["M2.5 3.5h11v9h-11z", "M5 6.5 7 8l-2 1.5", "M8.5 10h2.5"],
  files: ["M2 4h4l1.5 1.5H14V13H2z"],
  file: ["M4 2h5l3 3v9H4z", "M9 2v3h3"],
  outline: ["M3 4h10", "M5 8h8", "M7 12h6"],
  history: ["M3 8a5 5 0 1 0 1.6-3.7L3 6", "M3 3v3h3", "M8 5.5V8l2 1.5"],
  newFile: ["M4 2h5l3 3v9H4z", "M8 7v4", "M6 9h4"],
  upload: ["M8 10V3", "M5 5.5 8 2.5l3 3", "M3 10v3h10v-3"],
  download: ["M8 2.5v7", "M5 7l3 3 3-3", "M3 10.5V13h10v-2.5"],
  comment: ["M2.5 3h11v8H7l-3 2.5V11H2.5z"],
  agent: ["M3 5.5h10v7H3z", "M8 5.5V3", "M6 8.3v1.4", "M10 8.3v1.4"],
  edit: ["M3 13l.7-3L10.5 3.2l2.3 2.3L6 12.3z"],
  minus: ["M3.5 8h9"],
  plus: ["M8 3.5v9", "M3.5 8h9"],
  eye: ["M1.5 8S4 4 8 4s6.5 4 6.5 4S12 12 8 12 1.5 8 1.5 8", "M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3"],
  link: ["M7 9l2-2", "M6.5 6.5l1.7-1.7a2.3 2.3 0 0 1 3.2 3.2L9.7 9.7", "M9.5 9.5l-1.7 1.7a2.3 2.3 0 0 1-3.2-3.2l1.7-1.7"],
  warning: ["M8 2.5 14.5 13h-13z", "M8 6.5v3", "M8 11.3h.01"],
} as const
export type Icon = keyof typeof paths

export const icon = <M>(h: Html.H<M>, name: Icon) =>
  h.svg
    .attrs({
      viewBox: "0 0 16 16",
      width: "16",
      height: "16",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": name === "more" ? "2.4" : "1.5",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    })
    .class("shrink-0")
    .children(paths[name].map((d) => h.path.attr("d", d)))
