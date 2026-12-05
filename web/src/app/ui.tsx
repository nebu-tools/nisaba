/**
 * The small parts every screen uses: icons, a modal dialog, a menu, and
 * forms that show the server's answer.
 *
 * A form shows the server's `message` next to the `field` it names. When the
 * server names no field, the form places the message by the error `code`,
 * never by its text. `too_many_attempts` and `busy` carry a wait; the form
 * counts it down and holds the button until it has passed.
 */
import { For, Show, createEffect, createSignal, createUniqueId, onCleanup, onMount, splitProps, type JSX } from "solid-js"
import { ApiFailure, type FailureCode } from "./api"

const ICONS = {
  files: "M3 2.5h6l3 3v8H3zM9 2.5v3h3",
  outline: "M3 4h10M5.5 8H13M5.5 12H13M3 8h.01M3 12h.01",
  search: "M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zM10.7 10.7 14 14",
  preview: "M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4z",
  source: "M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5",
  plus: "M8 3v10M3 8h10",
  upload: "M8 11V3M4.5 6.5 8 3l3.5 3.5M3 13h10",
  download: "M8 3v8M4.5 7.5 8 11l3.5-3.5M3 13h10",
  more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
  chevron: "M6 4l4 4-4 4",
  folder: "M2 4.5h4l1.5 1.5H14v6.5H2z",
  file: "M4 2.5h5l3 3v8H4zM9 2.5v3h3",
  image: "M2.5 3.5h11v9h-11zM2.5 10.5l3-3 3 3 2-2 3 3M10.5 6.5h.01",
  warning: "M8 2.5 14.5 13.5h-13zM8 6.5v3M8 11.5h.01",
  close: "M4 4l8 8M12 4l-8 8",
  people: "M6 7.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM1.5 13.5c0-2.5 2-4 4.5-4s4.5 1.5 4.5 4M10.5 3a2.5 2.5 0 0 1 0 4.5M12 9.8c1.5.5 2.5 1.8 2.5 3.7",
  keyboard: "M1.5 4.5h13v7h-13zM4 7h.01M6.5 7h.01M9 7h.01M11.5 7h.01M5 9.5h6",
  sun: "M8 10.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1",
  moon: "M13 9.5A5.5 5.5 0 0 1 6.5 3 5.5 5.5 0 1 0 13 9.5z",
  back: "M10 4 6 8l4 4",
  command: "M2.5 3.5h11v9h-11zM4.5 6.5 6.5 8l-2 1.5M8 9.5h3",
  person: "M8 8a2.75 2.75 0 1 0 0-5.5A2.75 2.75 0 0 0 8 8zM2.5 13.5c0-2.6 2.4-4 5.5-4s5.5 1.4 5.5 4",
  review: "M2.5 3h11v8H6.5L3.5 13.5V11h-1zM5.5 6.5h5M5.5 9h3.5",
  references: "M3.5 2.5h8.5a1 1 0 0 1 1 1v10H4.5a1 1 0 0 0-1 1v-11a1 1 0 0 1 1-1zM3.5 12.5h9.5M6 5.5h4.5M6 8h3.5",
  history: "M2.5 8a5.5 5.5 0 1 0 1.4-3.7L2.5 5.5M2.5 2.5v3h3M8 5v3.2l2.2 1.3",
  check: "M3.5 8.5 6.5 11.5 12.5 4.5",
  pencil: "M11.5 2.5 13.5 4.5 5.5 12.5H3.5V10.5z",
} as const

export type IconName = keyof typeof ICONS

/** A 16 px line icon. It is decoration: the control beside it carries the name. */
export function Icon(props: { name: IconName; class?: string }): JSX.Element {
  return (
    <svg class={`icon ${props.class ?? ""}`} viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
      <path d={ICONS[props.name]} />
    </svg>
  )
}

/**
 * A modal dialog. The browser's own `<dialog>` keeps the focus inside, closes
 * on Escape and gives the focus back to where it was.
 */
export function Dialog(props: { title: string; onClose: () => void; children: JSX.Element; wide?: boolean; class?: string }): JSX.Element {
  let element!: HTMLDialogElement
  const id = createUniqueId()
  onMount(() => element.showModal())
  // Closing before the element leaves the page gives the focus back to where it was.
  // The close event of that close arrives later and must not close a dialog that opened meanwhile.
  let removed = false
  // When the focused control is taken off the page, as a removed list row is, the focus falls out of the
  // dialog and the browser no longer closes it on Escape. This does.
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === "Escape" && element.open && !element.contains(document.activeElement)) element.close()
  }
  window.addEventListener("keydown", onKey)
  onCleanup(() => {
    removed = true
    window.removeEventListener("keydown", onKey)
    if (element.open) element.close()
  })
  return (
    <dialog
      ref={(el) => (element = el)}
      class={`dialog ${props.wide ? "wide" : ""} ${props.class ?? ""}`}
      aria-labelledby={id}
      onClose={() => !removed && props.onClose()}
      onClick={(e) => e.target === element && element.close()}
    >
      <header class="dialog-head">
        <h2 id={id}>{props.title}</h2>
        <button type="button" class="ghost square" aria-label="Close" onClick={() => element.close()}>
          <Icon name="close" />
        </button>
      </header>
      <div class="dialog-body">{props.children}</div>
    </dialog>
  )
}

export interface MenuItem {
  label: string
  run: () => void
  danger?: boolean
  disabled?: boolean
  /** Shown at the right, such as a shortcut. */
  hint?: string
}

/**
 * A button that opens a list of actions. Arrow keys, Home and End move,
 * Enter and Space choose, Escape closes and returns the focus to the button.
 */
export function Menu(props: { label: string; items: MenuItem[]; children: JSX.Element; class?: string; align?: "left" | "right"; title?: string }): JSX.Element {
  const [open, setOpen] = createSignal(false)
  let button!: HTMLButtonElement
  let list: HTMLDivElement | undefined
  const items = (): HTMLButtonElement[] => [...(list?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])]
  const close = (refocus: boolean): void => {
    setOpen(false)
    if (refocus) button.focus()
  }
  const outside = (event: Event): void => {
    if (open() && !button.parentElement!.contains(event.target as Node)) close(false)
  }
  document.addEventListener("pointerdown", outside)
  onCleanup(() => document.removeEventListener("pointerdown", outside))
  createEffect(() => open() && queueMicrotask(() => items()[0]?.focus()))
  const onKey = (event: KeyboardEvent): void => {
    const all = items()
    const at = all.indexOf(document.activeElement as HTMLButtonElement)
    const go = (i: number): void => (event.preventDefault(), all[(i + all.length) % all.length]?.focus())
    if (event.key === "ArrowDown") go(at + 1)
    else if (event.key === "ArrowUp") go(at - 1)
    else if (event.key === "Home") go(0)
    else if (event.key === "End") go(all.length - 1)
    else if (event.key === "Tab") close(false)
    else if (event.key === "Escape") {
      event.preventDefault()
      event.stopPropagation()
      close(true)
    }
  }
  return (
    <span class="menu">
      <button
        ref={(el) => (button = el)}
        type="button"
        class={props.class ?? "ghost"}
        aria-haspopup="menu"
        aria-expanded={open()}
        aria-label={props.label}
        title={props.title ?? props.label}
        onClick={() => setOpen(!open())}
        onKeyDown={(e) => e.key === "ArrowDown" && !open() && (e.preventDefault(), setOpen(true))}
      >
        {props.children}
      </button>
      <Show when={open()}>
        <div ref={(el) => (list = el)} class={`menu-list ${props.align === "right" ? "right" : ""}`} role="menu" aria-label={props.label} onKeyDown={onKey}>
          <For each={props.items}>
            {(item) => (
              <button
                type="button"
                role="menuitem"
                classList={{ danger: item.danger === true }}
                disabled={item.disabled}
                onClick={() => (close(true), item.run())}
              >
                <span>{item.label}</span>
                <Show when={item.hint}>
                  <kbd>{item.hint}</kbd>
                </Show>
              </button>
            )}
          </For>
        </div>
      </Show>
    </span>
  )
}

export interface FormState {
  busy: () => boolean
  /** The server's message for the field `name`, when its last answer was about it. */
  errorFor: (name: string) => string | undefined
  /** A message that belongs to no field. */
  general: () => string | undefined
  /** Seconds until the server takes another try, or 0. */
  wait: () => number
  submit: (event: SubmitEvent) => void
  /** Forgets the last error. */
  reset: () => void
}

/**
 * The state of one form. `submit` gets the form's values by input name; an
 * `ApiFailure` it throws is shown. `fieldOf` says, for error codes that
 * name no field, which field the message belongs to. `fields` lists the
 * form's inputs, so a message about another field is not lost.
 */
export function createForm(options: {
  fields: string[]
  submit: (values: Record<string, string>) => Promise<void>
  fieldOf?: Partial<Record<FailureCode, string>>
}): FormState {
  const [busy, setBusy] = createSignal(false)
  const [failure, setFailure] = createSignal<ApiFailure | Error>()
  const [wait, setWait] = createSignal(0)
  let timer: ReturnType<typeof setInterval> | undefined
  onCleanup(() => clearInterval(timer))
  const placed = (): string | undefined => {
    const f = failure()
    if (!(f instanceof ApiFailure)) return undefined
    const field = f.field ?? options.fieldOf?.[f.code]
    return field && options.fields.includes(field) ? field : undefined
  }
  const countdown = (seconds: number): void => {
    clearInterval(timer)
    setWait(Math.ceil(seconds))
    timer = setInterval(() => setWait((s) => (s <= 1 ? (clearInterval(timer), 0) : s - 1)), 1000)
  }
  return {
    busy,
    wait,
    errorFor: (name) => (placed() === name ? failure()?.message : undefined),
    general: () => (failure() && !placed() ? failure()!.message : undefined),
    reset: () => setFailure(undefined),
    submit: (event) => {
      event.preventDefault()
      if (busy() || wait() > 0) return
      const form = event.currentTarget as HTMLFormElement
      const values: Record<string, string> = {}
      for (const [key, value] of new FormData(form)) if (typeof value === "string") values[key] = value
      setBusy(true)
      setFailure(undefined)
      options
        .submit(values)
        .catch((error: unknown) => {
          const f = error instanceof Error ? error : new Error(String(error))
          setFailure(f)
          if (f instanceof ApiFailure && f.retryAfter) countdown(f.retryAfter)
          // Put the focus on the field the answer is about.
          queueMicrotask(() => {
            const name = placed()
            if (name) (form.elements.namedItem(name) as HTMLElement | null)?.focus()
          })
        })
        .finally(() => setBusy(false))
    },
  }
}

type InputProps = Omit<JSX.InputHTMLAttributes<HTMLInputElement>, "form" | "name">

/** A labelled input of a form, with the server's message for it underneath. */
export function Field(props: { form: FormState; name: string; label: string; hint?: string } & InputProps): JSX.Element {
  const [own, rest] = splitProps(props, ["form", "name", "label", "hint"])
  const id = createUniqueId()
  const error = (): string | undefined => own.form.errorFor(own.name)
  let input!: HTMLInputElement
  // The browser honours `autofocus` once per page load; a screen shown later needs the focus set.
  onMount(() => rest.autofocus && !input.closest("dialog") && input.focus())
  return (
    <div class="field">
      <label for={id}>{own.label}</label>
      <input
        ref={(el) => (input = el)}
        id={id}
        name={own.name}
        aria-invalid={error() ? "true" : undefined}
        aria-describedby={`${error() ? `${id}-error ` : ""}${own.hint ? `${id}-hint` : ""}` || undefined}
        {...rest}
      />
      <Show when={own.hint}>
        <p id={`${id}-hint`} class="hint">
          {own.hint}
        </p>
      </Show>
      <Show when={error()}>
        <p id={`${id}-error`} class="field-error" role="alert">
          {error()}
        </p>
      </Show>
    </div>
  )
}

/** The submit button of a form and its general message. */
export function Submit(props: { form: FormState; children: JSX.Element; class?: string; disabled?: boolean }): JSX.Element {
  return (
    <>
      <Show when={props.form.general()}>
        <p class="form-error" role="alert">
          {props.form.general()}
          <Show when={props.form.wait() > 0}> You can try again in {props.form.wait()} s.</Show>
        </p>
      </Show>
      <button type="submit" class={props.class ?? "primary"} disabled={props.disabled || props.form.busy() || props.form.wait() > 0}>
        {props.children}
      </button>
    </>
  )
}

/** Asks before something that cannot be undone. */
export function Confirm(props: { title: string; text: string; action: string; run: () => Promise<void>; onClose: () => void }): JSX.Element {
  const form = createForm({ fields: [], submit: async () => (await props.run(), props.onClose()) })
  return (
    <Dialog title={props.title} onClose={props.onClose}>
      <form onSubmit={form.submit}>
        <p>{props.text}</p>
        <div class="dialog-actions">
          <button type="button" class="quiet" autofocus onClick={props.onClose}>
            Cancel
          </button>
          <Submit form={form} class="danger">
            {props.action}
          </Submit>
        </div>
      </form>
    </Dialog>
  )
}

/** A date as the project list shows it: the time today, else the day. */
export function when(seconds: number, now = new Date()): string {
  const date = new Date(seconds * 1000)
  const sameDay = date.toDateString() === now.toDateString()
  if (sameDay) return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
  const sameYear = date.getFullYear() === now.getFullYear()
  return date.toLocaleDateString(undefined, sameYear ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" })
}

/** Starts a download of `bytes` under `name`. */
export function download(name: string, bytes: BlobPart, type: string): void {
  const url = URL.createObjectURL(new Blob([bytes], { type }))
  const link = document.createElement("a")
  link.href = url
  link.download = name
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
