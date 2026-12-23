/** The choices about how Nisaba looks. The account screen, Appearance and the editor's `Aa` show the same ones. */
import type { Html } from "effect/ui/html"
import type { Prefs, PrefsEdit } from "../../workspace/prefs"
import { checkbox, iconButton, segmented } from "./controls"

export const lineHeights = [
  { value: "1.35", label: "Compact" },
  { value: "1.5", label: "Comfortable" },
  { value: "1.75", label: "Relaxed" },
] as const
export const nearestLineHeight = (n: number) =>
  lineHeights.reduce((a, b) => (Math.abs(Number(b.value) - n) < Math.abs(Number(a.value) - n) ? b : a)).value

type Change<M> = (edit: PrefsEdit) => M
interface Steps {
  readonly key: "editorFontSize" | "textViewFontSize"
  readonly label: string
  readonly min: number
  readonly max: number
}
/** One pixel from the size that holds when it is applied, which may be newer than the one on screen. */
export const stepped =
  ({ key, min, max }: Pick<Steps, "key" | "min" | "max">, by: 1 | -1): PrefsEdit =>
  (now) => ({ [key]: Math.max(min, Math.min(max, now[key] + by)) })
const stepper = <M>(h: Html.H<M>, o: Steps, prefs: Prefs, change: Change<M>) =>
  h.div.class("flex items-center gap-2").attrs({ role: "group", "aria-label": o.label }).children(
    h.span.class("flex-1").children(o.label),
    iconButton(h, {
      icon: "minus",
      label: `Smaller, ${o.label.toLowerCase()}`,
      onPress: change(stepped(o, -1)),
      ...(prefs[o.key] <= o.min ? { blocked: `${o.min} px is the smallest` } : {}),
    }),
    h.output.class("w-12 text-center tabular-nums").children(`${prefs[o.key]} px`),
    iconButton(h, {
      icon: "plus",
      label: `Larger, ${o.label.toLowerCase()}`,
      onPress: change(stepped(o, 1)),
      ...(prefs[o.key] >= o.max ? { blocked: `${o.max} px is the largest` } : {}),
    }),
  )
const line = <M>(h: Html.H<M>, label: string, control: ReturnType<typeof segmented<M, string>>) =>
  h.div.class("flex flex-wrap items-center justify-between gap-2").children(h.span.attr("aria-hidden", "true").children(label), control)

export const editorPrefs = <M>(h: Html.H<M>, prefs: Prefs, change: Change<M>) => [
  stepper(h, { key: "editorFontSize", label: "Source text size", min: 11, max: 20 }, prefs, change),
  line(
    h,
    "Line height",
    segmented<M, string>(h, {
      key: "line-height",
      label: "Line height",
      value: nearestLineHeight(prefs.editorLineHeight),
      items: lineHeights,
      onPick: (v) => change(() => ({ editorLineHeight: Number(v) })),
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
      onPick: (v) => change(() => ({ editorTabSize: Number(v) })),
    }),
  ),
  checkbox(h, { label: "Wrap long lines", checked: prefs.editorWrap, onChange: (editorWrap) => change(() => ({ editorWrap })) }),
  checkbox(h, { label: "Line numbers", checked: prefs.editorLineNumbers, onChange: (editorLineNumbers) => change(() => ({ editorLineNumbers })) }),
]
export const themePrefs = <M>(h: Html.H<M>, prefs: Prefs, change: Change<M>) => [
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
      onPick: (v) => change(() => ({ theme: v as Prefs["theme"] })),
    }),
  ),
  checkbox(h, {
    label: "Dim pages in dark mode",
    checked: prefs.dimPagesInDark,
    onChange: (dimPagesInDark) => change(() => ({ dimPagesInDark })),
  }),
]
/** How Text view reads, on screen and aloud. */
export const readingPrefs = <M>(h: Html.H<M>, prefs: Prefs, change: Change<M>) => [
  stepper(h, { key: "textViewFontSize", label: "Text view size", min: 14, max: 28 }, prefs, change),
  checkbox(h, {
    label: "Describe marks while reading",
    hint: 'For screen readers. Text view says "inserted" and "end insertion" around each comment and edit.',
    checked: prefs.srMarkBoundaries,
    onChange: (srMarkBoundaries) => change(() => ({ srMarkBoundaries })),
  }),
]
