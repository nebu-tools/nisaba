/** Which panes each preset opens, and what fits on the window. Pure, so every width can be tested. */
export type Preset = "write" | "review" | "focus"
export type Pane = "paper" | "notes" | "source" | "files"
export interface Panes {
  readonly files: boolean
  readonly source: boolean
  readonly notes: boolean
  /** Whether the paper scrolls along with the cursor in the source. */
  readonly follow: boolean
}
export interface Layout {
  readonly preset: Preset
  readonly panes: Readonly<Record<Preset, Panes>>
  /** The one pane on a narrow window. */
  readonly single: Pane
}
export const defaultPanes: Record<Preset, Panes> = {
  write: { files: true, source: true, notes: false, follow: true },
  review: { files: false, source: false, notes: true, follow: false },
  focus: { files: false, source: true, notes: false, follow: true },
}
export const initialLayout = (role: string): Layout => ({
  preset: role === "owner" || role === "editor" ? "write" : "review",
  panes: defaultPanes,
  single: "paper",
})
export const current = (l: Layout) => l.panes[l.preset]
export const change = (l: Layout, panes: Partial<Panes>): Layout => ({ ...l, panes: { ...l.panes, [l.preset]: { ...current(l), ...panes } } })

/** The size classes of the window: 1280, 960 and 720 pixels. */
export type Size = "wide" | "desk" | "tablet" | "phone"
export const sizeOf = (width: number): Size => (width >= 1280 ? "wide" : width >= 960 ? "desk" : width >= 720 ? "tablet" : "phone")

export interface Arrangement {
  readonly files: "docked" | "over" | "none"
  readonly source: boolean
  readonly paper: boolean
  /** `lane` stands beside the pages and follows them; `over` is a plain list above the paper's edge. */
  readonly notes: "lane" | "over" | "none"
}
export function arrange(l: Layout, width: number): Arrangement {
  const size = sizeOf(width)
  const p = current(l)
  if (size === "phone")
    return {
      files: l.single === "files" ? "docked" : "none",
      source: l.single === "source",
      paper: l.single === "paper" || l.single === "notes",
      notes: l.single === "notes" ? "over" : "none",
    }
  const lane = l.preset === "review" && (size === "wide" || !p.source)
  return {
    files: !p.files ? "none" : size === "wide" ? "docked" : "over",
    source: p.source,
    paper: true,
    notes: !p.notes ? "none" : lane ? "lane" : "over",
  }
}
/** Opens or closes a pane the way the window allows: on a phone, by going to it. */
export function toggle(l: Layout, pane: "files" | "source" | "notes", width: number, open?: boolean): Layout {
  if (sizeOf(width) === "phone") {
    const to = open ?? l.single !== pane
    return { ...l, single: to ? pane : l.single === pane ? "paper" : l.single }
  }
  return change(l, { [pane]: open ?? !current(l)[pane] })
}
export const limits = {
  files: { min: 180, max: 400, normal: 240 },
  outline: { min: 100, normal: 240 },
  notes: { min: 280, max: 460, normal: 344 },
  source: { min: 360 },
  paper: { min: 320 },
} as const
export const clamp = (n: number, min: number, max: number) => Math.min(Math.max(n, min), Math.max(min, max))

const KEY = "nisaba.layout.v1"
/** The layout is kept per device. A guest's first visit starts from the defaults, as there is nothing stored yet. */
export function loadLayout(role: string, storage?: Pick<Storage, "getItem">): Layout {
  const start = initialLayout(role)
  try {
    const raw = JSON.parse((storage ?? localStorage).getItem(KEY) ?? "null")
    const panes = Object.fromEntries(
      (["write", "review", "focus"] as const).map((preset) => [
        preset,
        Object.fromEntries(
          (["files", "source", "notes", "follow"] as const).map((k) => [
            k,
            typeof raw?.[preset]?.[k] === "boolean" ? raw[preset][k] : defaultPanes[preset][k],
          ]),
        ),
      ]),
    ) as unknown as Layout["panes"]
    return { ...start, panes }
  } catch {
    return start
  }
}
export function saveLayout(l: Layout, storage?: Pick<Storage, "setItem">) {
  try {
    ;(storage ?? localStorage).setItem(KEY, JSON.stringify(l.panes))
  } catch {
    /* Blocked storage: the layout lasts for this visit. */
  }
}
