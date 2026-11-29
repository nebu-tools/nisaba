/**
 * The command palette and the shortcut sheet.
 *
 * The palette lists every command, every file and every heading of the
 * project. Typing narrows the list; Up and Down move, Enter runs, Escape
 * closes. The focus stays in the input, and the list tells assistive
 * technology which entry is active.
 */
import { For, Show, createEffect, createMemo, createSignal, type JSX } from "solid-js"
import { EDITOR_KEYS, keyLabel, type Command } from "./commands"
import { rank } from "./search"
import { Dialog } from "./ui"

export interface PaletteEntry {
  kind: "command" | "file" | "heading"
  title: string
  /** Shown after the title: a key, or the file a heading is in. */
  detail?: string
  run: () => void
}

/** The most entries of one kind the palette shows. */
const SHOWN = 50

export function Palette(props: { entries: () => PaletteEntry[]; only?: PaletteEntry["kind"]; onClose: () => void }): JSX.Element {
  const [query, setQuery] = createSignal("")
  const [active, setActive] = createSignal(0)
  const all = props.entries()
  const shown = createMemo(() => {
    const pool = props.only ? all.filter((e) => e.kind === props.only) : all
    const q = query().trim()
    // Without a query the headings would bury the commands and files.
    if (!q) return pool.filter((e) => e.kind !== "heading").slice(0, SHOWN * 2)
    // Among equal matches a command comes before a file, and a file before a heading.
    const first = { command: 2, file: 1, heading: 0 }
    return rank(pool, q, (e) => e.title, (e) => first[e.kind]).slice(0, SHOWN)
  })
  createEffect(() => (shown(), setActive(0)))
  let list: HTMLUListElement | undefined
  createEffect(() => list?.querySelector(`[data-index="${active()}"]`)?.scrollIntoView({ block: "nearest" }))
  const run = (entry: PaletteEntry | undefined): void => {
    if (!entry) return
    props.onClose()
    // After the dialog has closed and given the focus back, so a command that moves the focus keeps it.
    queueMicrotask(entry.run)
  }
  const onKey = (event: KeyboardEvent): void => {
    const n = shown().length
    const moves: Record<string, () => void> = {
      ArrowDown: () => setActive((i) => (n ? (i + 1) % n : 0)),
      ArrowUp: () => setActive((i) => (n ? (i - 1 + n) % n : 0)),
      PageDown: () => setActive((i) => Math.min(Math.max(0, n - 1), i + 10)),
      PageUp: () => setActive((i) => Math.max(0, i - 10)),
      Enter: () => run(shown()[active()]),
    }
    const move = moves[event.key]
    if (!move) return
    event.preventDefault()
    move()
  }
  const LABEL: Record<PaletteEntry["kind"], string> = { command: "Command", file: "File", heading: "Heading" }
  return (
    <Dialog title={props.only === "file" ? "Go to file" : "Commands, files and headings"} onClose={props.onClose} class="palette">
      <input
        class="palette-input"
        type="text"
        role="combobox"
        aria-expanded="true"
        aria-controls="palette-list"
        aria-activedescendant={shown().length > 0 ? `palette-${active()}` : undefined}
        aria-label={props.only === "file" ? "File name" : "Search commands, files and headings"}
        placeholder={props.only === "file" ? "Type a file name" : "Type a command, a file name or a heading"}
        autocomplete="off"
        spellcheck={false}
        autofocus
        value={query()}
        onInput={(e) => setQuery(e.currentTarget.value)}
        onKeyDown={onKey}
      />
      <ul ref={(el) => (list = el)} id="palette-list" class="palette-list" role="listbox" aria-label="Results">
        <For each={shown()}>
          {(entry, i) => (
            <li
              id={`palette-${i()}`}
              data-index={i()}
              role="option"
              aria-selected={i() === active()}
              onPointerMove={() => setActive(i())}
              onClick={() => run(entry)}
            >
              <span class="palette-kind">{LABEL[entry.kind]}</span>
              <span class="palette-title">{entry.title}</span>
              <Show when={entry.detail}>
                <span class="palette-detail">{entry.detail}</span>
              </Show>
            </li>
          )}
        </For>
      </ul>
      <Show when={shown().length === 0}>
        <p class="empty palette-empty">Nothing matches “{query()}”.</p>
      </Show>
    </Dialog>
  )
}

/** Every command with a key, by group, and the editor's own keys. */
export function ShortcutSheet(props: { commands: Command[]; onClose: () => void }): JSX.Element {
  const groups = createMemo(() => {
    const out = new Map<string, { title: string; keys: string }[]>()
    for (const c of props.commands) {
      if (!c.keys || c.available?.() === false) continue
      out.set(c.group, [...(out.get(c.group) ?? []), { title: c.title, keys: c.keys }])
    }
    out.set("In the editor", EDITOR_KEYS)
    return [...out]
  })
  const label = (keys: string): string =>
    keys
      .split(", ")
      .map((k) => keyLabel(k))
      .join(", ")
  return (
    <Dialog title="Keyboard shortcuts" onClose={props.onClose} wide>
      <div class="shortcuts">
        <For each={groups()}>
          {([group, rows]) => (
            <section>
              <h3>{group}</h3>
              <dl>
                <For each={rows}>
                  {(row) => (
                    <div>
                      <dt>{row.title}</dt>
                      <dd>
                        <kbd>{label(row.keys)}</kbd>
                      </dd>
                    </div>
                  )}
                </For>
              </dl>
            </section>
          )}
        </For>
      </div>
      <p class="hint">Every command is also in the command palette. Open it with {keyLabel("Mod+K")}.</p>
    </Dialog>
  )
}
