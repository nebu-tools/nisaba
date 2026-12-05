/**
 * The References panel: browse, filter, import (with pinakes diagnostics and
 * duplicate resolution), edit, delete, and cite project references (DESIGN.md §7 & §9).
 */
import { For, Show, createMemo, createSignal, type JSX } from "solid-js"
import {
  applyReferenceEdit,
  defaultImportDecisions,
  type DuplicateMatch,
  type ImportDecision,
  type ImportPreview,
  type ReferenceEdit,
  type ReferenceRecord,
} from "../sync/references"
import { Confirm, Dialog, Icon } from "./ui"

const IMPORT_FORMATS: { value: string; label: string }[] = [
  { value: "", label: "Auto-detect format" },
  { value: "ris", label: "RIS (.ris)" },
  { value: "bibtex", label: "BibTeX (.bib)" },
  { value: "biblatex", label: "BibLaTeX (.bib)" },
  { value: "csl-json", label: "CSL-JSON (.json)" },
  { value: "medline", label: "PubMed MEDLINE (.nbib)" },
  { value: "pubmed-xml", label: "PubMed XML (.xml)" },
  { value: "wos", label: "Web of Science (plain text)" },
  { value: "wos-tab", label: "Web of Science (tab-delimited)" },
  { value: "csv", label: "CSV / TSV" },
]

const CSL_TYPES: { value: string; label: string }[] = [
  { value: "article-journal", label: "Journal article" },
  { value: "book", label: "Book" },
  { value: "chapter", label: "Book chapter" },
  { value: "paper-conference", label: "Conference paper" },
  { value: "report", label: "Report" },
  { value: "thesis", label: "Thesis" },
  { value: "webpage", label: "Web page" },
  { value: "dataset", label: "Dataset" },
  { value: "manuscript", label: "Manuscript" },
  { value: "document", label: "Document" },
]

export function ReferencesPanel(props: {
  references: () => ReferenceRecord[]
  canManage: boolean
  canInsert: boolean
  onPreviewImport: (bytes: Uint8Array, format: string | undefined) => Promise<ImportPreview>
  onCommitImport: (preview: ImportPreview, decisions: ImportDecision[]) => void
  onUpdate: (id: string, cslJson: string) => void
  onDelete: (id: string) => void
  onInsertCitation: (key: string) => void
  onInsertBibliography: () => void
  onCopyCitation: (key: string) => void
  actions?: (actions: { focus: () => void; openImport: () => void }) => void
}): JSX.Element {
  const [query, setQuery] = createSignal("")
  const [importing, setImporting] = createSignal(false)
  const [editing, setEditing] = createSignal<ReferenceRecord>()
  const [deleting, setDeleting] = createSignal<ReferenceRecord>()
  let filterInput!: HTMLInputElement

  props.actions?.({
    focus: () => filterInput?.focus(),
    openImport: () => {
      if (props.canManage) setImporting(true)
    },
  })

  const filtered = createMemo(() => {
    const q = query().trim().toLowerCase()
    const list = props.references()
    if (!q) return list
    return list.filter(
      (r) =>
        r.citationKey.toLowerCase().includes(q) ||
        r.title.toLowerCase().includes(q) ||
        r.authors.toLowerCase().includes(q) ||
        (r.year !== undefined && String(r.year).includes(q)) ||
        r.containerTitle.toLowerCase().includes(q) ||
        r.doi.toLowerCase().includes(q),
    )
  })

  return (
    <section class="panel references-panel" aria-label="References">
      <header class="panel-head">
        <h2>References</h2>
        <div class="panel-actions">
          <Show when={props.canManage}>
            <button type="button" class="quiet small" onClick={() => setImporting(true)}>
              Import
            </button>
          </Show>
        </div>
      </header>

      <div class="ref-controls">
        <input
          ref={(el) => (filterInput = el)}
          type="search"
          aria-label="Filter references"
          placeholder="Filter by key, title, author, year…"
          autocomplete="off"
          spellcheck={false}
          value={query()}
          onInput={(e) => setQuery(e.currentTarget.value)}
        />
        <Show when={props.canInsert}>
          <button
            type="button"
            class="quiet small ref-bib-btn"
            title='Insert #bibliography("references.yml") at the cursor'
            onClick={() => props.onInsertBibliography()}
          >
            Insert #bibliography
          </button>
        </Show>
      </div>

      <Show
        when={filtered().length > 0}
        fallback={
          <p class="empty pad">
            {props.references().length === 0
              ? props.canManage
                ? 'No references yet. Import RIS, BibTeX, CSL-JSON, PubMed, Web of Science, or CSV, then cite with @key and #bibliography("references.yml").'
                : "No references in this project yet."
              : "No matching references."}
          </p>
        }
      >
        <ul class="ref-list" aria-label="Reference entries">
          <For each={filtered()}>
            {(ref) => (
              <li class="ref-card">
                <div class="ref-card-head">
                  <code class="ref-key">@{ref.citationKey}</code>
                  <Show when={ref.year !== undefined}>
                    <span class="ref-year">{ref.year}</span>
                  </Show>
                </div>
                <p class="ref-title">{ref.title || "Untitled reference"}</p>
                <Show when={ref.authors}>
                  <p class="ref-authors">{ref.authors}</p>
                </Show>
                <Show when={ref.containerTitle}>
                  <p class="ref-venue">{ref.containerTitle}</p>
                </Show>
                <div class="ref-actions">
                  <Show when={props.canInsert}>
                    <button
                      type="button"
                      class="quiet small"
                      onClick={() => props.onInsertCitation(ref.citationKey)}
                    >
                      Insert @{ref.citationKey}
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="ghost small"
                    aria-label={`Copy @${ref.citationKey}`}
                    onClick={() => props.onCopyCitation(ref.citationKey)}
                  >
                    Copy
                  </button>
                  <Show when={props.canManage}>
                    <button
                      type="button"
                      class="ghost small"
                      aria-label={`Edit ${ref.citationKey}`}
                      onClick={() => setEditing(ref)}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      class="ghost small danger"
                      aria-label={`Delete ${ref.citationKey}`}
                      onClick={() => setDeleting(ref)}
                    >
                      Delete
                    </button>
                  </Show>
                </div>
              </li>
            )}
          </For>
        </ul>
      </Show>

      <Show when={importing()}>
        <ImportDialog
          existing={props.references()}
          onPreview={props.onPreviewImport}
          onCommit={(preview, decisions) => {
            props.onCommitImport(preview, decisions)
            setImporting(false)
          }}
          onClose={() => setImporting(false)}
        />
      </Show>

      <Show when={editing()}>
        {(rec) => (
          <EditReferenceDialog
            record={rec()}
            references={props.references()}
            onSave={(json) => {
              props.onUpdate(rec().id, json)
              setEditing(undefined)
            }}
            onClose={() => setEditing(undefined)}
          />
        )}
      </Show>

      <Show when={deleting()}>
        {(rec) => (
          <Confirm
            title={`Delete @${rec().citationKey}?`}
            text={`This removes “${rec().title || rec().citationKey}” from the project library for every member.`}
            action="Delete reference"
            onClose={() => setDeleting(undefined)}
            run={() => {
              props.onDelete(rec().id)
              return Promise.resolve()
            }}
          />
        )}
      </Show>
    </section>
  )
}

function ImportDialog(props: {
  existing: ReferenceRecord[]
  onPreview: (bytes: Uint8Array, format: string | undefined) => Promise<ImportPreview>
  onCommit: (preview: ImportPreview, decisions: ImportDecision[]) => void
  onClose: () => void
}): JSX.Element {
  const [pasted, setPasted] = createSignal("")
  const [format, setFormat] = createSignal("")
  const [fileName, setFileName] = createSignal<string>()
  const [fileBytes, setFileBytes] = createSignal<Uint8Array>()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const [preview, setPreview] = createSignal<ImportPreview>()
  const [decisions, setDecisions] = createSignal<ImportDecision[]>([])

  const existingById = createMemo(() => new Map(props.existing.map((r) => [r.id, r])))

  const onFile = async (file: File | undefined): Promise<void> => {
    if (!file) return
    setFileName(file.name)
    setFileBytes(new Uint8Array(await file.arrayBuffer()))
    setError(undefined)
  }

  const runPreview = async (event: Event): Promise<void> => {
    event.preventDefault()
    const bytes = fileBytes() ?? (pasted().trim() ? new TextEncoder().encode(pasted()) : undefined)
    if (!bytes || bytes.length === 0) {
      setError("Upload a file or paste references first.")
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const result = await props.onPreview(bytes, format() || undefined)
      setPreview(result)
      setDecisions(defaultImportDecisions(result))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const setDecision = (index: number, next: ImportDecision): void => {
    setDecisions((prev) => prev.map((d, i) => (i === index ? next : d)))
  }

  const counts = createMemo(() => {
    let add = 0
    let replace = 0
    let skip = 0
    for (const d of decisions()) {
      if (d.action === "add") add++
      else if (d.action === "replace") replace++
      else skip++
    }
    return { add, replace, skip }
  })

  const matchesFor = (index: number): DuplicateMatch[] =>
    (preview()?.matches ?? []).filter((m) => m.imported_index === index)

  return (
    <Dialog title="Import references" wide onClose={props.onClose}>
      <Show
        when={preview()}
        fallback={
          <form class="ref-import-form" onSubmit={(e) => void runPreview(e)}>
            <p class="note">
              Import RIS, BibTeX, BibLaTeX, CSL-JSON, PubMed (.nbib or XML), Web of Science, or CSV/TSV. Duplicates are checked before anything is added.
            </p>
            <div class="field">
              <label for="ref-import-file">Reference file</label>
              <input
                id="ref-import-file"
                type="file"
                accept=".ris,.bib,.bibtex,.json,.csljson,.nbib,.xml,.txt,.csv,.tsv"
                onChange={(e) => void onFile(e.currentTarget.files?.[0])}
              />
              <Show when={fileName()}>
                <p class="hint">
                  Selected: {fileName()}{" "}
                  <button
                    type="button"
                    class="ghost small"
                    onClick={() => {
                      setFileName(undefined)
                      setFileBytes(undefined)
                    }}
                  >
                    Clear file
                  </button>
                </p>
              </Show>
            </div>
            <div class="field">
              <label for="ref-import-text">Or paste references</label>
              <textarea
                id="ref-import-text"
                rows={8}
                spellcheck={false}
                placeholder={"TY  - JOUR\nTI  - Moths of the forest edge\nAU  - Adeyemi, Ada\nPY  - 2019\nER  - "}
                value={pasted()}
                onInput={(e) => {
                  setPasted(e.currentTarget.value)
                  setFileBytes(undefined)
                  setFileName(undefined)
                  setError(undefined)
                }}
              />
            </div>
            <div class="field">
              <label for="ref-import-format">Format</label>
              <select id="ref-import-format" value={format()} onChange={(e) => setFormat(e.currentTarget.value)}>
                <For each={IMPORT_FORMATS}>{(opt) => <option value={opt.value}>{opt.label}</option>}</For>
              </select>
            </div>
            <Show when={error()}>
              <p class="form-error" role="alert">
                {error()}
              </p>
            </Show>
            <div class="dialog-actions">
              <button type="button" class="quiet" onClick={props.onClose}>
                Cancel
              </button>
              <button type="submit" class="primary" disabled={busy()}>
                {busy() ? "Checking…" : "Preview import"}
              </button>
            </div>
          </form>
        }
      >
        {(res) => (
          <div class="ref-import-preview">
            <p class="note">
              {res().format ? `Detected format: ${res().format}. ` : ""}
              {res().items.length} {res().items.length === 1 ? "reference" : "references"} parsed
              {res().matches.length > 0
                ? `, ${res().matches.length} potential ${res().matches.length === 1 ? "duplicate" : "duplicates"} found.`
                : "."}
            </p>

            <Show when={res().diagnostics.length > 0}>
              <div class="ref-diagnostics" role="region" aria-label="Import diagnostics">
                <h3>Diagnostics</h3>
                <ul>
                  <For each={res().diagnostics}>
                    {(d) => (
                      <li data-severity={d.severity}>
                        <strong>{d.severity}</strong>
                        <Show when={d.line !== undefined}> (line {d.line})</Show>: {d.message}
                      </li>
                    )}
                  </For>
                </ul>
              </div>
            </Show>

            <Show
              when={res().items.length > 0}
              fallback={<p class="empty">No references could be parsed from this input.</p>}
            >
              <ul class="ref-preview-list" aria-label="Parsed references">
                <For each={res().items}>
                  {(item) => {
                    const itemMatches = (): DuplicateMatch[] => matchesFor(item.index)
                    const existingMatch = (): DuplicateMatch | undefined =>
                      itemMatches().find((m) => m.other_kind === "existing" && m.existing_id)
                    const decision = (): ImportDecision => decisions()[item.index] ?? { action: "add" }
                    const decisionValue = (): string => {
                      const d = decision()
                      if (d.action === "replace") return `replace:${d.existingId}`
                      return d.action
                    }
                    return (
                      <li class="ref-preview-item" classList={{ duplicate: itemMatches().length > 0 }}>
                        <div class="ref-preview-info">
                          <div class="ref-card-head">
                            <code class="ref-key">@{item.citation_key}</code>
                            <Show when={item.year !== undefined}>
                              <span class="ref-year">{item.year}</span>
                            </Show>
                          </div>
                          <p class="ref-title">{item.title || "Untitled reference"}</p>
                          <Show when={item.authors}>
                            <p class="ref-authors">{item.authors}</p>
                          </Show>
                          <For each={itemMatches()}>
                            {(m) => {
                              const existingRec = m.existing_id ? existingById().get(m.existing_id) : undefined
                              const targetLabel =
                                m.other_kind === "existing"
                                  ? `existing @${existingRec?.citationKey ?? m.existing_id ?? ""}`
                                  : `imported item #${(m.other_imported_index ?? 0) + 1}`
                              return (
                                <p class="ref-dup-note">
                                  <span class="ref-dup-badge">{m.exact ? "Exact duplicate" : m.relation}</span> of{" "}
                                  {targetLabel}
                                  <Show when={m.reasons.length > 0}> — {m.reasons.join("; ")}</Show>
                                </p>
                              )
                            }}
                          </For>
                        </div>
                        <div class="ref-preview-action">
                          <label class="sr-only" for={`ref-decision-${item.index}`}>
                            Action for {item.title || item.citation_key}
                          </label>
                          <select
                            id={`ref-decision-${item.index}`}
                            value={decisionValue()}
                            onChange={(e) => {
                              const val = e.currentTarget.value
                              if (val.startsWith("replace:")) {
                                setDecision(item.index, { action: "replace", existingId: val.slice("replace:".length) })
                              } else if (val === "skip") {
                                setDecision(item.index, { action: "skip" })
                              } else {
                                setDecision(item.index, { action: "add" })
                              }
                            }}
                          >
                            <option value="add">Add</option>
                            <Show when={existingMatch()?.existing_id}>
                              {(eid) => <option value={`replace:${eid()}`}>Replace existing</option>}
                            </Show>
                            <option value="skip">Skip</option>
                          </select>
                        </div>
                      </li>
                    )
                  }}
                </For>
              </ul>
            </Show>

            <div class="dialog-actions">
              <button type="button" class="quiet" onClick={() => setPreview(undefined)}>
                Back
              </button>
              <button
                type="button"
                class="primary"
                disabled={counts().add === 0 && counts().replace === 0}
                onClick={() => props.onCommit(res(), decisions())}
              >
                {counts().replace > 0
                  ? `Apply (${counts().add} add, ${counts().replace} replace)`
                  : `Add ${counts().add} ${counts().add === 1 ? "reference" : "references"}`}
              </button>
            </div>
          </div>
        )}
      </Show>
    </Dialog>
  )
}

function EditReferenceDialog(props: {
  record: ReferenceRecord
  references: ReferenceRecord[]
  onSave: (cslJson: string) => void
  onClose: () => void
}): JSX.Element {
  const [citationKey, setCitationKey] = createSignal(props.record.citationKey)
  const [type, setType] = createSignal(props.record.type)
  const [title, setTitle] = createSignal(props.record.title)
  const [authors, setAuthors] = createSignal(props.record.authors)
  const [year, setYear] = createSignal(props.record.year !== undefined ? String(props.record.year) : "")
  const [containerTitle, setContainerTitle] = createSignal(props.record.containerTitle)
  const [volume, setVolume] = createSignal(props.record.volume)
  const [issue, setIssue] = createSignal(props.record.issue)
  const [page, setPage] = createSignal(props.record.page)
  const [doi, setDoi] = createSignal(props.record.doi)
  const [error, setError] = createSignal<string>()

  const typeOptions = createMemo(() => {
    const cur = props.record.type
    if (!cur || CSL_TYPES.some((t) => t.value === cur)) return CSL_TYPES
    return [{ value: cur, label: cur }, ...CSL_TYPES]
  })

  const save = (event: Event): void => {
    event.preventDefault()
    const key = citationKey().trim()
    if (!key) {
      setError("Citation key is required.")
      return
    }
    if (props.references.some((r) => r.id !== props.record.id && r.citationKey === key)) {
      setError(`Citation key "@${key}" is already used by another reference.`)
      return
    }
    if (year().trim() && !/^-?\d{1,4}$/.test(year().trim())) {
      setError("Year must be a number, e.g. 2024.")
      return
    }
    const edit: ReferenceEdit = {
      citationKey: key,
      type: type(),
      title: title(),
      authors: authors(),
      year: year(),
      containerTitle: containerTitle(),
      volume: volume(),
      issue: issue(),
      page: page(),
      doi: doi(),
    }
    const updated = applyReferenceEdit(props.record.item, edit)
    props.onSave(JSON.stringify(updated))
  }

  return (
    <Dialog title={`Edit @${props.record.citationKey}`} onClose={props.onClose}>
      <form class="ref-edit-form" onSubmit={save}>
        <div class="ref-edit-row">
          <div class="field">
            <label for="ref-edit-key">Citation key</label>
            <input
              id="ref-edit-key"
              type="text"
              required
              value={citationKey()}
              onInput={(e) => (setCitationKey(e.currentTarget.value), setError(undefined))}
            />
          </div>
          <div class="field">
            <label for="ref-edit-type">Type</label>
            <select id="ref-edit-type" value={type()} onChange={(e) => setType(e.currentTarget.value)}>
              <For each={typeOptions()}>{(opt) => <option value={opt.value}>{opt.label}</option>}</For>
            </select>
          </div>
        </div>
        <div class="field">
          <label for="ref-edit-title">Title</label>
          <input id="ref-edit-title" type="text" value={title()} onInput={(e) => setTitle(e.currentTarget.value)} />
        </div>
        <div class="field">
          <label for="ref-edit-authors">Authors</label>
          <input
            id="ref-edit-authors"
            type="text"
            value={authors()}
            onInput={(e) => setAuthors(e.currentTarget.value)}
          />
          <p class="hint">Separate multiple authors with semicolons, e.g. Adeyemi, Ada; Lind, Bo</p>
        </div>
        <div class="ref-edit-row">
          <div class="field">
            <label for="ref-edit-year">Year</label>
            <input
              id="ref-edit-year"
              type="text"
              inputMode="numeric"
              value={year()}
              onInput={(e) => (setYear(e.currentTarget.value), setError(undefined))}
            />
          </div>
          <div class="field">
            <label for="ref-edit-doi">DOI</label>
            <input id="ref-edit-doi" type="text" value={doi()} onInput={(e) => setDoi(e.currentTarget.value)} />
          </div>
        </div>
        <div class="field">
          <label for="ref-edit-container">Journal / container</label>
          <input
            id="ref-edit-container"
            type="text"
            value={containerTitle()}
            onInput={(e) => setContainerTitle(e.currentTarget.value)}
          />
        </div>
        <div class="ref-edit-row three">
          <div class="field">
            <label for="ref-edit-volume">Volume</label>
            <input id="ref-edit-volume" type="text" value={volume()} onInput={(e) => setVolume(e.currentTarget.value)} />
          </div>
          <div class="field">
            <label for="ref-edit-issue">Issue</label>
            <input id="ref-edit-issue" type="text" value={issue()} onInput={(e) => setIssue(e.currentTarget.value)} />
          </div>
          <div class="field">
            <label for="ref-edit-page">Pages</label>
            <input id="ref-edit-page" type="text" value={page()} onInput={(e) => setPage(e.currentTarget.value)} />
          </div>
        </div>
        <Show when={error()}>
          <p class="form-error" role="alert">
            {error()}
          </p>
        </Show>
        <div class="dialog-actions">
          <button type="button" class="quiet" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" class="primary">
            <Icon name="check" /> Save reference
          </button>
        </div>
      </form>
    </Dialog>
  )
}
