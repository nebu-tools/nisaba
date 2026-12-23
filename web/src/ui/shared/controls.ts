/**
 * Nisaba's controls: the headless kit with the app's looks. Screens pass
 * words, values and messages; colours and sizes live here.
 */
import { Schema } from "effect"
import { UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { AlertDialog, Button, Dialog, Field, Input, Menu, RadioGroup, Select, Toggle } from "effect/ui/kit"
import { icon, type Icon } from "./icons"

type Kids<M> = View.Children<M>
export type Variant = "primary" | "secondary" | "quiet" | "danger" | "danger-solid"
const base =
  "inline-flex shrink-0 cursor-default items-center justify-center gap-1.5 whitespace-nowrap rounded-control transition-colors duration-80 " +
  "aria-disabled:text-ink-3 aria-disabled:border-line disabled:text-ink-3 disabled:border-line pointer-coarse:min-h-11"
const looks: Record<Variant, string> = {
  primary:
    "border border-transparent bg-accent font-bold text-accent-ink enabled:hover:bg-accent-hover disabled:border-line disabled:bg-sunken aria-disabled:bg-sunken",
  secondary: "border border-line-strong bg-raised text-ink enabled:hover:border-ink-2 enabled:active:bg-sunken",
  quiet: "border border-transparent text-ink enabled:hover:bg-sunken enabled:active:bg-sunken",
  danger: "border border-bad text-bad enabled:hover:bg-bad-soft",
  "danger-solid": "border border-transparent bg-bad font-bold text-surface enabled:hover:opacity-90",
}
export interface ButtonLook {
  readonly variant?: Variant
  readonly small?: boolean
}
const buttonClass = ({ variant = "secondary", small }: ButtonLook) => `${base} ${looks[variant]} ${small ? "h-6.5 px-2" : "h-7.5 px-3"}`

export interface ButtonOptions<M> extends ButtonLook {
  readonly label: string
  readonly onPress?: M | undefined
  readonly icon?: Icon
  readonly id?: string
  readonly submit?: boolean
  /** Why it cannot be used. It stays focusable and says so. */
  readonly blocked?: string | undefined
  readonly disabled?: boolean
  readonly busy?: boolean
  /** The accessible name when the words need a subject. It starts with the visible label. */
  readonly name?: string
  readonly shortcut?: string
}
export const button = <M>(h: Html.H<M>, o: ButtonOptions<M>) => {
  const off = o.disabled || o.busy || o.blocked !== undefined
  let element = h.button.class(buttonClass(o)).attrs({
    "aria-label": o.name,
    title: o.blocked ?? o.shortcut,
    "aria-keyshortcuts": undefined,
    "aria-busy": o.busy ? "true" : undefined,
    "aria-description": o.blocked,
  })
  if (o.id) element = element.id(o.id)
  return Button(h, {
    element,
    props: { type: o.submit ? "submit" : "button", disabled: off, focusableWhenDisabled: o.blocked !== undefined || o.busy === true },
    ...(o.onPress !== undefined ? { onPress: o.onPress as NoInfer<M> } : {}),
  }).children(o.icon && icon(h, o.icon), o.label)
}
export const iconButton = <M>(
  h: Html.H<M>,
  o: { icon: Icon; label: string; onPress?: M; shortcut?: string; blocked?: string | undefined; id?: string; inverse?: boolean; expanded?: boolean },
) => {
  let element = h.button
    .class(
      "relative inline-flex size-7 shrink-0 cursor-default items-center justify-center rounded-control aria-disabled:text-ink-3 pointer-coarse:size-11",
      o.inverse ? "text-surface hover:bg-ink-2" : "text-ink-2 enabled:hover:bg-sunken enabled:hover:text-ink",
    )
    .attrs({
      "aria-label": o.label,
      title: o.blocked ?? (o.shortcut ? `${o.label} (${o.shortcut})` : o.label),
      "aria-expanded": o.expanded === undefined ? undefined : o.expanded ? "true" : "false",
    })
  if (o.id) element = element.id(o.id)
  return Button(h, {
    element,
    props: { disabled: o.blocked !== undefined, focusableWhenDisabled: true },
    ...(o.onPress !== undefined ? { onPress: o.onPress as NoInfer<M> } : {}),
  }).children(icon(h, o.icon))
}
/** A link that looks like a button or like text. The router takes the click. */
export const link = <M>(h: Html.H<M>, o: { href: string; label: string; variant?: Variant | "text"; icon?: Icon; name?: string }) =>
  h.a
    .class(!o.variant || o.variant === "text" ? "text-accent underline underline-offset-2 hover:text-accent-hover" : buttonClass({ variant: o.variant }))
    .attrs({ href: o.href, "aria-label": o.name })
    .children(o.icon && icon(h, o.icon), o.label)

export const toggle = <M>(
  h: Html.H<M>,
  o: { label: string; pressed: boolean; onToggle: (pressed: boolean) => M; icon?: Icon; id?: string; shortcut?: string; disabled?: boolean },
) => {
  let element = h.button
    .class(
      base,
      "h-6.5 px-2 border border-transparent text-ink-2 enabled:hover:bg-sunken aria-pressed:border-line-strong aria-pressed:bg-raised aria-pressed:font-bold aria-pressed:text-ink",
    )
    .attrs({ title: o.shortcut })
  if (o.id) element = element.id(o.id)
  return Toggle(h, { element, props: { pressed: o.pressed, disabled: o.disabled ?? false }, onToggle: ({ pressed }) => o.onToggle(pressed) }).children(
    o.icon && icon(h, o.icon),
    o.label,
  )
}

/** Exactly one of a few. The bold width is reserved, so labels do not shift. */
export const segmented = <M, V extends string>(
  h: Html.H<M>,
  o: { key: string; label: string; value: V; items: readonly { value: V; label: string; title?: string }[]; onPick: (value: V) => M; tone?: "suggesting" | undefined },
) =>
  RadioGroup(h, {
    key: o.key,
    props: { value: o.value, items: o.items.map((i) => ({ value: i.value })) },
    onEmit: { Picked: ({ value }) => o.onPick(value as V) },
    view: (p) =>
      p
        .root(h.div.class("inline-flex shrink-0 rounded-control bg-sunken p-0.5"))
        .attr("aria-label", o.label)
        .children(
          o.items.map((i) =>
            p
              .radio({
                element: h.button
                  .class(
                    "grid h-5.5 cursor-default place-items-center rounded-mark px-2 text-ink-2 pointer-coarse:h-10",
                    i.value === o.value && "seg-on bg-raised font-bold ring-1 ring-line-strong",
                    i.value === o.value && (o.tone === "suggesting" ? "text-ins" : "text-ink"),
                  )
                  .attrs({ title: i.title }),
                value: i.value,
              })
              .children(
                h.span.class("col-start-1 row-start-1").children(i.label),
                h.span.class("invisible col-start-1 row-start-1 font-bold").attr("aria-hidden", "true").children(i.label),
              ),
          ),
        ),
  })

/** A list of choices with a sentence each, such as the export formats. */
export const choices = <M, V extends string>(
  h: Html.H<M>,
  o: { key: string; label: string; value: V; items: readonly { value: V; label: string; hint?: string }[]; onPick: (value: V) => M },
) =>
  RadioGroup(h, {
    key: o.key,
    props: { value: o.value, items: o.items.map((i) => ({ value: i.value })) },
    onEmit: { Picked: ({ value }) => o.onPick(value as V) },
    view: (p) =>
      p
        .root(h.div.class("flex flex-col gap-0.5"))
        .attr("aria-label", o.label)
        .children(
          o.items.map((i) =>
            p
              .radio({
                element: h.button.class(
                  "seg-row flex w-full cursor-default items-start gap-2 rounded-control px-2 py-1.5 text-left hover:bg-sunken",
                  i.value === o.value && "bg-accent-soft hover:bg-accent-soft",
                ),
                value: i.value,
              })
              .children(
                h.span
                  .class("mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border border-line-strong bg-raised")
                  .children(i.value === o.value && h.span.class("size-2 rounded-full bg-accent")),
                h.span.class("min-w-0").children(
                  h.span.class("block break-words", i.value === o.value && "font-bold").children(i.label),
                  i.hint && h.span.class("block wrap-break-word text-note text-ink-2").children(i.hint),
                ),
              ),
          ),
        ),
  })

const inputLook =
  "w-full min-w-0 rounded-control border border-line-strong bg-raised px-2.5 text-ink placeholder:text-ink-3 aria-invalid:border-bad disabled:text-ink-3"
export interface FieldOptions<M> {
  readonly key: string
  readonly label: string
  readonly value: string
  readonly onUpdate: (value: string) => M
  readonly hint?: string | undefined
  readonly error?: string | null | undefined
  readonly type?: "text" | "email" | "password" | "search" | "number"
  readonly autocomplete?: string
  readonly placeholder?: string
  readonly id?: string
  readonly hideLabel?: boolean
  readonly readOnly?: boolean
  readonly maxLength?: number
}
export const textField = <M>(h: Html.H<M>, o: FieldOptions<M>) =>
  Field(h, {
    key: o.key,
    props: { invalid: !!o.error, described: !o.error && !!o.hint },
    view: (f) =>
      f.root(h.div.class("flex min-w-0 flex-col gap-1")).children(
        f.label(h.label.class(o.hideLabel ? "sr-only" : "font-bold")).children(o.label),
        Input(h, {
          element: f.control(h.input.class(inputLook, "h-8 pointer-coarse:h-11", o.readOnly && "bg-sunken")).attrs({
            type: o.type ?? "text",
            autocomplete: o.autocomplete ?? "off",
            placeholder: o.placeholder,
            readonly: o.readOnly ? "" : undefined,
            maxlength: o.maxLength?.toString(),
            "data-field": o.id ?? o.key,
          }),
          props: { value: o.value },
          onUpdate: ({ value }) => o.onUpdate(value),
        }),
        o.error
          ? f.error(h.p.class("flex items-start gap-1.5 text-note text-bad"))?.children(icon(h, "warning"), h.span(o.error))
          : o.hint && f.description(h.p.class("text-note text-ink-2")).children(o.hint),
      ),
  })
/** Several lines of text. Ctrl+Enter submits; Escape cancels. Neither fires while an IME composes. */
export const textArea = <M>(
  h: Html.H<M>,
  o: {
    label: string
    value: string
    onUpdate: (value: string) => M
    onSubmit?: M
    onCancel?: M
    id: string
    describedBy?: string | undefined
    placeholder?: string
    source?: boolean
    hideLabel?: boolean
  },
) =>
  h.div.class("flex flex-col gap-1").children(
    h.label.attr("for", o.id).class(o.hideLabel ? "sr-only" : "font-bold").children(o.label),
    h.textarea
      .id(o.id)
      .class(inputLook, "min-h-16 resize-y py-1.5 leading-5 field-sizing-content max-h-60", o.source && "font-source text-source")
      .attrs({ rows: "3", placeholder: o.placeholder, "aria-describedby": o.describedBy })
      .value(o.value)
      .on("input", ({ value }) => o.onUpdate(value))
      .on("keydown", (k) =>
        k.composing
          ? undefined
          : k.key === "Enter" && (k.ctrl || k.meta)
            ? o.onSubmit
            : k.key === "Escape"
              ? o.onCancel
              : undefined,
      ),
  )
export const checkbox = <M>(h: Html.H<M>, o: { label: string; checked: boolean; onChange: (checked: boolean) => M; hint?: string; disabled?: boolean }) =>
  h.label.class("flex cursor-default items-start gap-2 py-1").children(
    h.input
      .class("mt-0.5 size-4 shrink-0 accent-accent")
      .attrs({ type: "checkbox" })
      .disabled(o.disabled ?? false)
      .checked(o.checked)
      .on("change", ({ checked }) => o.onChange(checked === true)),
    h.span(h.span.class("block").children(o.label), o.hint && h.span.class("block text-note text-ink-2").children(o.hint)),
  )

// ---- Dialogs ---------------------------------------------------------------

const panel =
  "dialog-popup relative flex max-h-[min(46rem,calc(100dvh-2rem))] w-full flex-col overflow-hidden rounded-dialog bg-surface text-ink shadow-dialog"
const widths = { narrow: "max-w-md", medium: "max-w-xl", wide: "max-w-[46rem]", palette: "max-w-[38rem] self-start mt-[12vh]", full: "max-w-6xl" } as const
/** A modal dialog. Mount it while it is open; the title and the actions stay put and the body scrolls. */
export const dialog = <M, C extends Kids<M>, F extends Kids<M>>(
  h: Html.H<M>,
  o: {
    key: string
    title: string
    onClose: M
    body: C
    footer?: F
    width?: keyof typeof widths
    /** Leaves the title to screen readers and lets the body reach the edges. */
    bare?: boolean
    drawer?: boolean
  },
) =>
  Dialog(h, {
    key: o.key,
    props: { open: true },
    onEmit: { RequestedOpen: () => undefined, RequestedClose: () => o.onClose, Settled: () => undefined },
    view: (d) =>
      h.div.class("contents").children(
        d.portal(h.div)?.children(
          d.backdrop(h.div.class("dialog-backdrop fixed inset-0")),
          d.viewport(h.div.class("fixed inset-0 flex", o.drawer ? "justify-end" : "items-center justify-center p-4")).children(
            d
              .popup(
                h.div.class(
                  o.drawer
                    ? "drawer-popup relative flex h-full w-full max-w-[60rem] flex-col overflow-hidden rounded-l-dialog bg-surface text-ink shadow-dialog"
                    : `${panel} ${widths[o.width ?? "medium"]}`,
                ),
              )
              .children(
                o.bare
                  ? d.title(h.h2.class("sr-only")).children(o.title)
                  : h.div.class("flex shrink-0 items-start gap-2 border-b border-line py-2.5 pr-12 pl-5").children(
                      d.title(h.h2.class("min-w-0 flex-1 py-0.5 font-paper text-title font-semibold break-words")).children(o.title),
                    ),
                h.div.class("min-h-0 flex-1 overflow-y-auto", !o.bare && !o.drawer && "px-5 py-4", o.drawer && "flex flex-col").children(...o.body),
                o.footer &&
                  h.div
                    .class("flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-line px-5 py-3")
                    .children(...o.footer),
                // Last in the order, first at the eye: opening a dialog lands on its first field, not on Close.
                !o.bare && h.div.class("absolute top-2.5 right-2.5").children(d.close(iconButton(h, { icon: "close", label: "Close" }))),
              ),
          ),
        ),
      ),
  })

/** States the consequence and repeats the verb. Focus starts on Cancel. */
export const confirm = <M>(
  h: Html.H<M>,
  o: { key: string; title: string; text: string; action: string; onConfirm: M; onClose: M; busy?: boolean; safe?: boolean; error?: string | null | undefined },
) =>
  AlertDialog(h, {
    key: o.key,
    props: { open: true },
    onEmit: { RequestedOpen: () => undefined, RequestedClose: () => o.onClose, Settled: () => undefined },
    view: (d) =>
      h.div.class("contents").children(
        d.portal(h.div)?.children(
          d.backdrop(h.div.class("dialog-backdrop fixed inset-0")),
          d.viewport(h.div.class("fixed inset-0 flex items-center justify-center p-4")).children(
            d.popup(h.div.class(`${panel} max-w-md`)).children(
              h.div.class("flex flex-col gap-2 overflow-y-auto px-5 py-4").children(
                d.title(h.h2.class("font-paper text-title font-semibold break-words")).children(o.title),
                d.description(h.p.class("text-ink-2 break-words")).children(o.text),
                o.error && errorLine(h, o.error),
              ),
              h.div.class("flex justify-end gap-2 border-t border-line px-5 py-3").children(
                d.close(d.initialFocus(h.button.class(buttonClass({})).attr("type", "button"))).children("Cancel"),
                button(h, { label: o.action, onPress: o.onConfirm, variant: o.safe ? "primary" : "danger-solid", busy: o.busy ?? false }),
              ),
            ),
          ),
        ),
      ),
  })

// ---- Menus and selects -----------------------------------------------------

const MenuRow = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  hint: Schema.optional(Schema.String),
  danger: Schema.optional(Schema.Boolean),
  disabled: Schema.optional(Schema.Boolean),
  /** Shows a tick, for a choice that is on. */
  on: Schema.optional(Schema.Boolean),
  /** Starts a new group. */
  line: Schema.optional(Schema.Boolean),
})
export type MenuRow = typeof MenuRow.Type
export const popup = "menu-popup z-50 rounded-note border border-line bg-raised p-1 text-left text-ink shadow-float outline-none"
const positioner = "m-0 border-0 bg-transparent p-0 overflow-visible"
const row =
  "flex min-h-7.5 cursor-default items-center gap-2 rounded-control px-2 outline-none data-[highlighted]:bg-accent-soft data-[disabled]:text-ink-3 pointer-coarse:min-h-11"

const MenuMessage = UiSchema.TaggedEnum({ Opened: { open: Schema.Boolean }, Picked: { value: Schema.String } })
/** A button that opens a menu. It keeps its own open state and only reports what was picked. */
export const MenuButton = Html.component({
  name: "MenuButton",
  props: Schema.Struct({
    label: Schema.String,
    icon: Schema.optional(Schema.String),
    /** Shows only the icon; the label becomes the accessible name. */
    iconOnly: Schema.optional(Schema.Boolean),
    /** The full accessible name, starting with the visible label. */
    name: Schema.optional(Schema.String),
    items: Schema.Array(MenuRow),
    align: Schema.optional(Schema.Literals(["start", "end"])),
    bold: Schema.optional(Schema.Boolean),
    inTabOrder: Schema.optional(Schema.Boolean),
    id: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: MenuMessage,
  events: UiSchema.TaggedEnum({ Picked: { value: Schema.String } }),
}).make({
  init: () => ({ open: false }),
  update: {
    Opened: ($, { open }) => $.evolve({ open }),
    Picked: ($, { value }) => $.evolve({ open: false }).emit({ _tag: "Picked", value }),
  },
  view: (h, model) => {
    const p = h.props
    return Menu(h, {
      props: { open: model.open, side: "bottom", align: p.align ?? "start", sideOffset: 4, items: p.items.map((i) => ({ value: i.value, label: i.label, disabled: i.disabled ?? false })) },
      onEmit: {
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
        RequestedOpen: () => MenuMessage.Opened({ open: true }),
        RequestedClose: () => MenuMessage.Opened({ open: false }),
        Picked: ({ value }) => MenuMessage.Picked({ value }),
      },
      view: (m) =>
        h.div.class("inline-flex min-w-0").children(
          m
            .trigger({
              element: h.button
                .class(
                  p.iconOnly
                    ? "inline-flex size-7 shrink-0 cursor-default items-center justify-center rounded-control text-ink-2 hover:bg-sunken data-[popup-open]:bg-sunken pointer-coarse:size-11"
                    : "inline-flex h-6.5 min-w-0 cursor-default items-center gap-1 rounded-control px-1.5 hover:bg-sunken data-[popup-open]:bg-sunken pointer-coarse:h-11",
                  p.bold && "font-bold",
                )
                .attrs({
                  "aria-label": p.iconOnly ? p.label : p.name,
                  title: p.iconOnly ? p.label : undefined,
                  tabindex: p.inTabOrder === false ? "-1" : undefined,
                  "data-menu": p.id,
                }),
            })
            .children(
              p.icon && icon(h, p.icon as Icon),
              !p.iconOnly && h.span.class("truncate").children(p.label),
              !p.iconOnly && icon(h, "down"),
            ),
          m.positioner(h.div.class(positioner)).children(
            m.popup(h.div.class(popup, "min-w-44 max-w-80 max-h-[min(24rem,var(--available-height))] overflow-y-auto")).children(
              p.items.flatMap((i) => [
                i.line && m.separator(h.div.key("line-" + i.value).class("my-1 border-t border-line")),
                m.item({
                  element: h.div.class(row, i.danger && "text-bad").attrs({
                    "aria-label": i.label,
                    "aria-description": [i.on && "On", i.hint].filter(Boolean).join(". ") || undefined,
                  }),
                  value: i.value,
                }).children(
                  i.on !== undefined && h.span.class("w-4 shrink-0").children(i.on && icon(h, "check")),
                  h.span.class("min-w-0 flex-1 break-words").children(i.label),
                  i.hint && h.span.class("shrink-0 pl-4 text-note text-ink-3").children(i.hint),
                ),
              ]),
            ),
          ),
        ),
    })
  },
})

const SelectMessage = UiSchema.TaggedEnum({ Opened: { open: Schema.Boolean }, Picked: { value: Schema.String } })
export const SelectField = Html.component({
  name: "SelectField",
  props: Schema.Struct({
    label: Schema.String,
    hideLabel: Schema.optional(Schema.Boolean),
    value: Schema.String,
    items: Schema.Array(Schema.Struct({ value: Schema.String, label: Schema.String })),
    disabled: Schema.optional(Schema.Boolean),
    hint: Schema.optional(Schema.String),
    quiet: Schema.optional(Schema.Boolean),
    id: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: SelectMessage,
  events: UiSchema.TaggedEnum({ Picked: { value: Schema.String } }),
}).make({
  init: () => ({ open: false }),
  update: {
    Opened: ($, { open }) => $.evolve({ open }),
    Picked: ($, { value }) => (value === $.props.value ? $.evolve({ open: false }) : $.evolve({ open: false }).emit({ _tag: "Picked", value })),
  },
  view: (h, model) => {
    const p = h.props
    const current = p.items.find((i) => i.value === p.value)?.label ?? p.value
    return Select(h, {
      props: { open: model.open, items: p.items, value: p.value, disabled: p.disabled ?? false, modal: false, alignItemWithTrigger: false, sideOffset: 4, align: "start" },
      onEmit: {
        Picked: ({ value }) => (typeof value === "string" ? SelectMessage.Picked({ value }) : undefined),
        RequestedOpen: () => SelectMessage.Opened({ open: true }),
        RequestedClose: () => SelectMessage.Opened({ open: false }),
        Settled: () => undefined,
      },
      view: (s) =>
        h.div.class("flex min-w-0 flex-col gap-1").children(
          !p.hideLabel && h.span.class("font-bold").attr("aria-hidden", "true").children(p.label),
          s
            .trigger(
              h.button.class(
                "inline-flex min-w-0 cursor-default items-center justify-between gap-1.5 rounded-control text-ink data-[disabled]:text-ink-3 pointer-coarse:h-11",
                p.quiet
                  ? "h-6.5 px-1.5 hover:bg-sunken data-[popup-open]:bg-sunken"
                  : "h-8 border border-line-strong bg-raised px-2.5 hover:border-ink-2 data-[disabled]:border-line",
              ),
            )
            .attrs({ "aria-label": `${current}, ${p.label}`, title: p.hint, "data-field": p.id })
            .children(h.span.class("truncate").children(current), icon(h, "down")),
          p.hint && !p.quiet && h.p.class("text-note text-ink-2").children(p.hint),
          s.positioner(h.div.class(positioner)).children(
            s.popup(h.div.class(popup, "min-w-[var(--anchor-width)] max-w-96")).children(
              s.list(h.div.class("max-h-[min(20rem,var(--available-height))] overflow-y-auto")).attr("aria-label", p.label).children(
                p.items.map((i) =>
                  s.item({ element: h.div.class(row), value: i.value }).children(
                    h.span.class("w-4 shrink-0").children(i.value === p.value && icon(h, "check")),
                    s.itemText(h.div.class("min-w-0 flex-1 break-words")).children(i.label),
                  ),
                ),
              ),
            ),
          ),
        ),
    })
  },
})

// ---- Small pieces ----------------------------------------------------------

export const tag = <M>(h: Html.H<M>, text: string) =>
  h.span.class("shrink-0 rounded-mark border border-line-strong px-1 text-note leading-4 text-ink-2").children(text)

export const errorLine = <M>(h: Html.H<M>, text: string) =>
  h.p.class("flex items-start gap-1.5 text-bad").attr("role", "alert").children(icon(h, "warning"), h.span.class("min-w-0 break-words").children(text))

/** Said only when a wait is longer than a moment (CSS delays it by 400ms). */
export const waiting = <M>(h: Html.H<M>, text: string) => h.p.class("late text-ink-2").children(text)

export const avatar = <M>(h: Html.H<M>, o: { name: string; letters: string; color: number; label?: string }) =>
  h.span
    .class("who inline-grid size-6 shrink-0 place-items-center rounded-full text-[0.6875rem] font-bold leading-none", `who-${((o.color % 6) + 6) % 6}`)
    .attrs({ title: o.label ?? o.name, "aria-hidden": "true" })
    .children(o.letters)

/** One consistent colour per person when the server does not say. */
export const colorOf = (id: string) => [...id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % 6
