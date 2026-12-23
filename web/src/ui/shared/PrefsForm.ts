/** The choices about how Nisaba looks. The account screen and the editor's `Aa` show the same ones. */
import type { Html } from "effect/ui/html"
import type { Prefs } from "../../workspace/prefs"
import { checkbox, iconButton, segmented } from "./controls"

export const lineHeights = [
  { value: "1.35", label: "Compact" },
  { value: "1.5", label: "Comfortable" },
  { value: "1.75", label: "Relaxed" },
] as const
export const nearestLineHeight = (n: number) =>
  lineHeights.reduce((a, b) => (Math.abs(Number(b.value) - n) < Math.abs(Number(a.value) - n) ? b : a)).value

export const stepper = <M>(
  h: Html.H<M>,
  o: { label: string; value: number; min: number; max: number; unit: string; onChange: (value: number) => M },
) =>
  h.div.class("flex items-center gap-2").attrs({ role: "group", "aria-label": o.label }).children(
    h.span.class("flex-1").children(o.label),
    iconButton(h, {
      icon: "minus",
      label: `Smaller, ${o.label.toLowerCase()}`,
      onPress: o.onChange(Math.max(o.min, o.value - 1)),
      ...(o.value <= o.min ? { blocked: `${o.min} ${o.unit} is the smallest` } : {}),
    }),
    h.output.class("w-12 text-center tabular-nums").children(`${o.value} ${o.unit}`),
    iconButton(h, {
      icon: "plus",
      label: `Larger, ${o.label.toLowerCase()}`,
      onPress: o.onChange(Math.min(o.max, o.value + 1)),
      ...(o.value >= o.max ? { blocked: `${o.max} ${o.unit} is the largest` } : {}),
    }),
  )
const line = <M>(h: Html.H<M>, label: string, control: ReturnType<typeof segmented<M, string>>) =>
  h.div.class("flex flex-wrap items-center justify-between gap-2").children(h.span.attr("aria-hidden", "true").children(label), control)

export const editorPrefs = <M>(h: Html.H<M>, prefs: Prefs, change: (prefs: Prefs) => M) => [
  stepper(h, {
    label: "Source text size",
    value: prefs.editorFontSize,
    min: 11,
    max: 20,
    unit: "px",
    onChange: (editorFontSize) => change({ ...prefs, editorFontSize }),
  }),
  line(
    h,
    "Line height",
    segmented<M, string>(h, {
      key: "line-height",
      label: "Line height",
      value: nearestLineHeight(prefs.editorLineHeight),
      items: lineHeights,
      onPick: (v) => change({ ...prefs, editorLineHeight: Number(v) }),
    }),
  ),
  line(
    h,
    "Tab size",
    segmented<M, string>(h, {
      key: "tab",
      label: "Tab size",
      value: String(prefs.editorTabSize),
      items: [
        { value: "2", label: "2" },
        { value: "4", label: "4" },
      ],
      onPick: (v) => change({ ...prefs, editorTabSize: Number(v) }),
    }),
  ),
  checkbox(h, { label: "Wrap long lines", checked: prefs.editorWrap, onChange: (editorWrap) => change({ ...prefs, editorWrap }) }),
  checkbox(h, { label: "Line numbers", checked: prefs.editorLineNumbers, onChange: (editorLineNumbers) => change({ ...prefs, editorLineNumbers }) }),
]
export const themePrefs = <M>(h: Html.H<M>, prefs: Prefs, change: (prefs: Prefs) => M) => [
  line(
    h,
    "Theme",
    segmented<M, string>(h, {
      key: "theme",
      label: "Theme",
      value: prefs.theme,
      items: [
        { value: "light", label: "Light" },
        { value: "dark", label: "Dark" },
        { value: "system", label: "System" },
      ],
      onPick: (v) => change({ ...prefs, theme: v as Prefs["theme"] }),
    }),
  ),
  checkbox(h, {
    label: "Dim pages in dark mode",
    checked: prefs.dimPagesInDark,
    onChange: (dimPagesInDark) => change({ ...prefs, dimPagesInDark }),
  }),
]
