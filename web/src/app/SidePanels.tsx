/**
 * The search panel and the outline panel of the workspace.
 *
 * Search looks through every text file of the project in the client, which
 * holds them all, and lists the matches by file. Replace all is one change
 * to the document, so it is one step in history and one undo.
 */
import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, type JSX } from "solid-js"
import type { LoroDoc, LoroText } from "loro-crdt"
import type { FileIndex } from "../sync/files"
import { headings, replaceAll, searchFiles, type Heading, type SearchOptions, type SearchResult } from "./search"
import { Confirm } from "./ui"

const DEBOUNCE_MS = 150

export function SearchPanel(props: {
  doc: LoroDoc
  index: FileIndex
  /** Counts up whenever any text changed, so the results follow. */
  textsChanged: () => number
  canWrite: boolean
  open: (id: string, range: { from: number; to: number }) => void
  /** Hands the panel's "focus the query" action to the workspace. */
  actions?: (actions: { focus: (query?: string) => void }) => void
}): JSX.Element {
  const [query, setQuery] = createSignal("")
  const [replacement, setReplacement] = createSignal("")
  const [options, setOptions] = createSignal<SearchOptions>({ caseSensitive: false, wholeWord: false, regex: false })
  const [result, setResult] = createSignal<SearchResult>({ files: [], total: 0, capped: false })
  const [confirming, setConfirming] = createSignal(false)
  const [replaced, setReplaced] = createSignal<number>()
  let input!: HTMLInputElement
  let list: HTMLDivElement | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(timer))

  const run = (): void => {
    const files = props.index
      .list()
      .filter((f) => f.text)
      .map((f) => ({ id: f.id, path: f.path, text: props.index.read(f.id) ?? "" }))
    // New results replace the list. When the keyboard was in it, it stays at the same place.
    const at = buttons().indexOf(document.activeElement as HTMLButtonElement)
    setResult(searchFiles(files, query(), options()))
    if (at >= 0) queueMicrotask(() => (buttons()[Math.min(at, buttons().length - 1)] ?? input).focus())
  }
  createEffect(
    on([query, options, props.textsChanged], () => {
      clearTimeout(timer)
      timer = setTimeout(run, DEBOUNCE_MS)
    }),
  )
  props.actions?.({
    focus: (q) => {
      if (q) setQuery(q)
      input.focus()
      input.select()
    },
  })

  const toggle = (key: keyof SearchOptions): void => {
    setOptions({ ...options(), [key]: !options()[key] })
  }
  const buttons = (): HTMLButtonElement[] => [...(list?.querySelectorAll<HTMLButtonElement>("button.match") ?? [])]
  const onListKey = (event: KeyboardEvent): void => {
    const all = buttons()
    const at = all.indexOf(document.activeElement as HTMLButtonElement)
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
    event.preventDefault()
    const next = event.key === "ArrowDown" ? all[Math.min(all.length - 1, at + 1)] : at <= 0 ? input : all[at - 1]
    next?.focus()
  }
  const summary = createMemo(() => {
    const r = result()
    if (r.error) return `This is not a regular expression: ${r.error}`
    if (!query()) return "Type to search every text file of the project."
    if (r.total === 0) return "No matches."
    const files = r.files.length
    return `${r.capped ? "More than " : ""}${r.total} ${r.total === 1 ? "match" : "matches"} in ${files} ${files === 1 ? "file" : "files"}.`
  })
  const doReplace = (): Promise<void> => {
    const texts = result()
      .files.map((f) => props.index.get(f.id)?.text)
      .filter((t): t is LoroText => t !== undefined)
    setReplaced(replaceAll(props.doc, texts, query(), replacement(), options()))
    return Promise.resolve()
  }

  return (
    <section class="panel search-panel" aria-label="Search in project">
      <header class="panel-head">
        <h2>Search</h2>
      </header>
      <div class="search-form">
        <input
          ref={(el) => (input = el)}
          type="search"
          aria-label="Search in every file"
          placeholder="Search in every file"
          autocomplete="off"
          spellcheck={false}
          value={query()}
          onInput={(e) => (setReplaced(undefined), setQuery(e.currentTarget.value))}
          onKeyDown={(e) => e.key === "ArrowDown" && (e.preventDefault(), buttons()[0]?.focus())}
        />
        <div class="toggles" role="group" aria-label="Search options">
          <button type="button" class="toggle" aria-pressed={options().caseSensitive} title="Match case" onClick={() => toggle("caseSensitive")}>
            Aa<span class="sr-only"> Match case</span>
          </button>
          <button type="button" class="toggle" aria-pressed={options().wholeWord} title="Whole words" onClick={() => toggle("wholeWord")}>
            <u>ab</u>
            <span class="sr-only"> Whole words</span>
          </button>
          <button type="button" class="toggle" aria-pressed={options().regex} title="Regular expression" onClick={() => toggle("regex")}>
            .*<span class="sr-only"> Regular expression</span>
          </button>
        </div>
        <Show when={props.canWrite}>
          <input
            type="text"
            aria-label="Replace with"
            placeholder="Replace with"
            autocomplete="off"
            spellcheck={false}
            value={replacement()}
            onInput={(e) => setReplacement(e.currentTarget.value)}
          />
          <button type="button" disabled={result().total === 0 || result().capped} onClick={() => setConfirming(true)}>
            Replace all
          </button>
        </Show>
      </div>
      <p class="panel-note" classList={{ bad: result().error !== undefined }} role="status">
        {replaced() !== undefined ? `Replaced ${replaced()} ${replaced() === 1 ? "match" : "matches"}. Undo in the editor takes it back.` : summary()}
      </p>
      <div ref={(el) => (list = el)} class="results" onKeyDown={onListKey}>
        <For each={result().files}>
          {(file) => (
            <section aria-label={`Matches in ${file.path}`}>
              <h3>
                {file.path} <span class="count">{file.matches.length}</span>
              </h3>
              <For each={file.matches}>
                {(m) => (
                  <button type="button" class="match" onClick={() => props.open(file.id, { from: m.from, to: m.to })}>
                    <span class="line-no">{m.line}</span>
                    <span class="line-text">
                      {m.preview.slice(0, m.previewFrom)}
                      <mark>{m.preview.slice(m.previewFrom, m.previewTo)}</mark>
                      {m.preview.slice(m.previewTo)}
                    </span>
                  </button>
                )}
              </For>
            </section>
          )}
        </For>
      </div>
      <Show when={confirming()}>
        <Confirm
          title="Replace all?"
          text={`This replaces ${result().total} ${result().total === 1 ? "match" : "matches"} in ${result().files.length} ${result().files.length === 1 ? "file" : "files"} with “${replacement()}”, for every member.`}
          action="Replace all"
          onClose={() => setConfirming(false)}
          run={doReplace}
        />
      </Show>
    </section>
  )
}

export function OutlinePanel(props: { text: () => string | undefined; path: () => string | undefined; go: (heading: Heading) => void }): JSX.Element {
  const list = createMemo(() => headings(props.text() ?? ""))
  return (
    <section class="panel outline-panel" aria-label="Outline">
      <header class="panel-head">
        <h2>Outline</h2>
      </header>
      <Show when={list().length > 0} fallback={<p class="empty pad">{props.path() ? `${props.path()} has no headings. A heading is a line that starts with =.` : "Open a file to see its headings."}</p>}>
        <ul class="outline">
          <For each={list()}>
            {(h) => (
              <li>
                <button type="button" style={{ "padding-left": `${8 + (h.level - 1) * 12}px` }} onClick={() => props.go(h)}>
                  {h.title}
                </button>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  )
}
