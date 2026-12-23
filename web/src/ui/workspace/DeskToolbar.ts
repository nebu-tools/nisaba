/** The toolbar of the paper. What does not fit moves into one menu, in the same words. */
import type { View as Shown } from "../../api/api.gen"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { button, iconButton, MenuButton, segmented, SelectField, toggle, type MenuRow } from "../shared/controls"
import { icon } from "../shared/icons"
import type { Paper } from "./deskWatch"

export const views: readonly { value: Shown; label: string }[] = [
  { value: "written", label: "As written" },
  { value: "applied", label: "Suggestions applied" },
  { value: "original", label: "Original" },
]
export type Zoom = { readonly mode: "width" | "page" | "percent"; readonly factor: number }
export const steps = [50, 67, 80, 100, 125, 150, 200, 300] as const
export const percentOf = (zoom: Zoom, paper: Paper) => Math.round(100 * paper.scale * zoom.factor)
/** The next step up or down from any size, also from one between two steps. */
export function nextStep(percent: number, by: 1 | -1) {
  return by > 0 ? (steps.find((s) => s > percent + 1) ?? steps.at(-1)!) : (steps.filter((s) => s < percent - 1).at(-1) ?? steps[0])
}
export const zoomLabel = (zoom: Zoom, paper: Paper) => {
  const percent = `${percentOf(zoom, paper)}%`
  return zoom.mode === "width" ? `Fit width (${percent})` : zoom.mode === "page" ? `Fit page (${percent})` : percent
}

export interface ToolbarOptions<M> {
  readonly label: string
  readonly sourceOpen: boolean
  readonly text: boolean
  readonly view: Shown
  readonly paper: Paper
  readonly zoom: Zoom
  readonly follow: boolean
  readonly draft: boolean
  readonly onSource: M
  readonly onTypeset: M
  readonly onMode: (mode: "pages" | "text") => M
  readonly onView: (view: Shown) => M
  readonly onPage: (page: number) => M
  readonly onZoom: (value: string) => M
  readonly onFollow: (on: boolean) => M
  readonly onDraft: M
}
export const deskToolbar = <M>(h: Html.H<M>, o: ToolbarOptions<M>): View.Content<M, any> => {
  const { paper } = o
  const zooms: MenuRow[] = [
    { value: "width", label: "Fit width", hint: "0", on: o.zoom.mode === "width" },
    { value: "page", label: "Fit page", on: o.zoom.mode === "page" },
    ...steps.map((s, i) => ({ value: String(s), label: `${s}%`, line: i === 0, on: o.zoom.mode === "percent" && percentOf(o.zoom, paper) === s })),
  ]
  const more: MenuRow[] = [
    { value: "mode:pages", label: "Pages", on: !o.text },
    { value: "mode:text", label: "Text", on: o.text },
    ...views.map((v, i) => ({ value: "view:" + v.value, label: v.label, line: i === 0, on: v.value === o.view })),
    ...(o.text
      ? []
      : [
          { value: "zoom:width", label: "Fit width", line: true, on: o.zoom.mode === "width" },
          { value: "zoom:page", label: "Fit page", on: o.zoom.mode === "page" },
          { value: "zoom:in", label: "Larger", hint: "+" },
          { value: "zoom:out", label: "Smaller", hint: "-" },
        ]),
    { value: "follow", label: "Follow cursor", line: true, on: o.follow },
  ]
  const pick = (value: string): M => {
    const [kind, what] = value.split(":") as [string, string]
    if (kind === "mode") return o.onMode(what as "pages" | "text")
    if (kind === "view") return o.onView(what as Shown)
    if (kind === "zoom") return o.onZoom(what)
    return o.onFollow(!o.follow)
  }
  return h.div
    .class("@container flex h-9.5 min-w-0 flex-1 items-center bg-surface px-2 pointer-coarse:h-12")
    .attrs({ role: "group", "aria-label": "Paper controls" })
    .children(
      h.div.class("flex min-w-0 flex-1 items-center gap-1.5").children(
        toggle(h, { label: "Source", icon: "source", id: "source-toggle", pressed: o.sourceOpen, onToggle: () => o.onSource, shortcut: "Alt+Shift+E" }),
        h.button
          .id("typeset")
          .class("inline-flex h-6.5 min-w-16 shrink cursor-default items-center gap-1 rounded-control px-1.5 font-bold hover:bg-sunken pointer-coarse:h-11")
          .attrs({ type: "button", "aria-haspopup": "dialog", "aria-label": `${o.label}, choose the manuscript to typeset`, title: `${o.label} (Alt+Shift+T)` })
          .on("click", o.onTypeset)
          .children(h.span.class("truncate").children(o.label), icon(h, "down")),
        h.div.class("hidden @min-[34rem]:block").children(
          segmented(h, {
            key: "mode",
            label: "Show the paper as",
            value: o.text ? "text" : "pages",
            items: [
              { value: "pages", label: "Pages" },
              { value: "text", label: "Text" },
            ],
            onPick: o.onMode,
          }),
        ),
        h.div.class("hidden @min-[58rem]:block").children(
          SelectField(h, {
            key: "view",
            props: { label: "Which text to show", hideLabel: true, quiet: true, value: o.view, items: views },
            onEmit: { Picked: ({ value }) => o.onView(value as Shown) },
          }),
        ),
        h.span.class("flex-1"),
        o.draft && button(h, { label: "1 draft", name: "1 draft, go on writing", small: true, variant: "quiet", onPress: o.onDraft }),
        !o.text &&
          paper.count > 0 &&
          h.div
            .class("flex shrink-0 items-center tabular-nums")
            .attrs({ role: "group", "aria-label": "Page" })
            .children(
              h.div.class("hidden @min-[50rem]:block").children(
                iconButton(h, { icon: "up", label: "Previous page", onPress: o.onPage(paper.page - 1), ...(paper.page <= 0 ? { blocked: "This is the first page" } : {}) }),
              ),
              h.input
                .id("page-field")
                .class("h-6.5 w-9 rounded-control border border-line-strong bg-raised text-center pointer-coarse:h-11")
                .attrs({ inputmode: "numeric", "aria-label": `Page, of ${paper.count}`, autocomplete: "off" })
                .value(String(paper.page + 1))
                .on("change", ({ value }) => (/^\s*\d+\s*$/.test(value) ? o.onPage(Number(value) - 1) : undefined)),
              h.span.class("px-1").attr("aria-hidden", "true").children(`/ ${paper.count}`),
              h.div.class("hidden @min-[50rem]:block").children(
                iconButton(h, {
                  icon: "down",
                  label: "Next page",
                  onPress: o.onPage(paper.page + 1),
                  ...(paper.page >= paper.count - 1 ? { blocked: "This is the last page" } : {}),
                }),
              ),
            ),
        !o.text &&
          h.div.class("hidden items-center @min-[42rem]:flex").children(
            iconButton(h, { icon: "minus", label: "Smaller", shortcut: "-", onPress: o.onZoom("out") }),
            MenuButton(h, {
              key: "zoom",
              props: { label: zoomLabel(o.zoom, paper), name: `${zoomLabel(o.zoom, paper)}, zoom`, items: zooms, align: "end" },
              onEmit: { Picked: ({ value }) => o.onZoom(value) },
            }),
            iconButton(h, { icon: "plus", label: "Larger", shortcut: "+", onPress: o.onZoom("in") }),
          ),
        h.div.class("hidden @min-[58rem]:block").children(toggle(h, { label: "Follow", pressed: o.follow, onToggle: o.onFollow, shortcut: "The paper follows the cursor in the source" })),
        h.div.class("@min-[58rem]:hidden").children(
          MenuButton(h, { key: "more", props: { label: "More paper controls", icon: "more", iconOnly: true, items: more, align: "end" }, onEmit: { Picked: ({ value }) => pick(value) } }),
        ),
      ),
    )
}
