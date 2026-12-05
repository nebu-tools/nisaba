/**
 * The History panel: lists checkpoints, creates named checkpoints, inspects
 * version files and inline diffs against current text, and restores versions
 * non-destructively (DESIGN.md §5 & §9).
 */
import { For, Show, createEffect, createMemo, createSignal, on, type JSX } from "solid-js"
import { ApiFailure, call } from "./api"
import type { Checkpoint, CheckpointDetail, CheckpointFileDiff, CheckpointRestoreResult } from "./api.gen"
import {
  checkpointKindLabel,
  checkpointLabel,
  diffLines,
  diffStats,
  fileStatusLabel,
  formatCheckpointTime,
} from "./history"
import { Confirm, Icon } from "./ui"

export function HistoryPanel(props: {
  project: string
  canManage: boolean
  online: boolean
  onSaved: (checkpoint: Checkpoint) => void
  onRestored: (result: CheckpointRestoreResult) => void
  actions?: (actions: { focus: () => void; refresh: () => void }) => void
}): JSX.Element {
  const [checkpoints, setCheckpoints] = createSignal<Checkpoint[]>([])
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const [name, setName] = createSignal("")
  const [saving, setSaving] = createSignal(false)
  const [saveError, setSaveError] = createSignal<string>()

  const [selectedId, setSelectedId] = createSignal<string>()
  const [detail, setDetail] = createSignal<CheckpointDetail>()
  const [loadingDetail, setLoadingDetail] = createSignal(false)
  const [detailError, setDetailError] = createSignal<string>()
  const [selectedPath, setSelectedPath] = createSignal<string>()
  const [viewMode, setViewMode] = createSignal<"diff" | "full">("diff")
  const [confirmRestore, setConfirmRestore] = createSignal(false)
  const [lastRestore, setLastRestore] = createSignal<{ restoredName: string; safetyId: string }>()
  const [reverting, setReverting] = createSignal(false)
  const [revertError, setRevertError] = createSignal<string>()

  let nameInput: HTMLInputElement | undefined
  let listEpoch = 0

  const loadList = async (): Promise<void> => {
    const epoch = ++listEpoch
    setLoading(true)
    setError(undefined)
    try {
      const list = await call("checkpoints_list", { params: { project: props.project } })
      if (epoch !== listEpoch) return
      setCheckpoints(list)
    } catch (err) {
      if (epoch !== listEpoch) return
      setError(err instanceof ApiFailure ? err.message : "Could not load checkpoints.")
    } finally {
      if (epoch === listEpoch) setLoading(false)
    }
  }

  const loadDetail = async (id: string): Promise<void> => {
    setSelectedId(id)
    setDetail(undefined)
    setDetailError(undefined)
    setLoadingDetail(true)
    try {
      const res = await call("checkpoint_get", {
        params: { project: props.project, checkpoint: id },
      })
      if (selectedId() !== id) return
      setDetail(res)
      // Prefer the first changed file so the diff is immediately visible.
      const firstChanged = res.diffs.find((d) => d.status !== "unchanged")
      setSelectedPath(firstChanged?.path ?? res.diffs[0]?.path)
    } catch (err) {
      if (selectedId() !== id) return
      setDetailError(err instanceof ApiFailure ? err.message : "Could not load checkpoint.")
    } finally {
      if (selectedId() === id) setLoadingDetail(false)
    }
  }

  createEffect(
    on(
      () => props.project,
      () => {
        setSelectedId(undefined)
        setDetail(undefined)
        setLastRestore(undefined)
        setRevertError(undefined)
        void loadList()
      },
    ),
  )

  props.actions?.({
    focus: () => {
      if (nameInput) nameInput.focus()
    },
    refresh: () => void loadList(),
  })

  const saveCheckpoint = async (e: SubmitEvent): Promise<void> => {
    e.preventDefault()
    const trimmed = name().trim()
    if (!trimmed || saving()) return
    setSaving(true)
    setSaveError(undefined)
    try {
      const cp = await call("checkpoint_create", {
        params: { project: props.project },
        body: { name: trimmed },
      })
      listEpoch++
      setLoading(false)
      setName("")
      setCheckpoints((prev) => [cp, ...prev.filter((item) => item.id !== cp.id)])
      props.onSaved(cp)
    } catch (err) {
      setSaveError(err instanceof ApiFailure ? err.message : "Could not save checkpoint.")
    } finally {
      setSaving(false)
    }
  }

  const selectedFileDiff = createMemo<CheckpointFileDiff | undefined>(() => {
    const d = detail()
    const path = selectedPath()
    if (!d || !path) return undefined
    return d.diffs.find((f) => f.path === path)
  })

  const computedDiff = createMemo(() => {
    const file = selectedFileDiff()
    if (!file) return []
    if (file.checkpoint_text === undefined && file.current_text === undefined) return []
    return diffLines(file.checkpoint_text ?? "", file.current_text ?? "")
  })

  const stats = createMemo(() => diffStats(computedDiff()))

  const changedCount = createMemo(() => {
    const d = detail()
    if (!d) return 0
    return d.diffs.filter((f) => f.status !== "unchanged").length
  })

  const doRestore = async (): Promise<void> => {
    const d = detail()
    if (!d) return
    const res = await call("checkpoint_restore", {
      params: { project: props.project, checkpoint: d.checkpoint.id },
    })
    setConfirmRestore(false)
    setRevertError(undefined)
    if (res.safety_checkpoint_id) {
      setLastRestore({
        restoredName: checkpointLabel(res.restored),
        safetyId: res.safety_checkpoint_id,
      })
    } else {
      setLastRestore(undefined)
    }
    props.onRestored(res)
    await loadList()
    // Refresh the selected checkpoint detail so the diff reflects the restored state.
    await loadDetail(d.checkpoint.id)
  }

  const doRevertRestore = async (): Promise<void> => {
    const info = lastRestore()
    if (!info || reverting()) return
    setReverting(true)
    setRevertError(undefined)
    try {
      const res = await call("checkpoint_restore", {
        params: { project: props.project, checkpoint: info.safetyId },
      })
      setLastRestore(undefined)
      props.onRestored(res)
      await loadList()
      const currentSelected = selectedId()
      if (currentSelected) await loadDetail(currentSelected)
    } catch (err) {
      setRevertError(err instanceof ApiFailure ? err.message : "Could not revert restore.")
    } finally {
      setReverting(false)
    }
  }

  return (
    <section class="panel history-panel" aria-label="History">
      <header class="panel-head">
        <h2>History</h2>
        <button
          type="button"
          class="quiet small"
          disabled={loading() || !props.online}
          onClick={() => void loadList()}
        >
          Refresh
        </button>
      </header>

      <Show when={props.canManage}>
        <form class="history-form" onSubmit={(e) => void saveCheckpoint(e)}>
          <div class="history-form-row">
            <input
              ref={(el) => (nameInput = el)}
              type="text"
              aria-label="Checkpoint name"
              placeholder="Checkpoint name…"
              maxLength={200}
              disabled={!props.online || saving()}
              value={name()}
              onInput={(e) => {
                setSaveError(undefined)
                setName(e.currentTarget.value)
              }}
            />
            <button
              type="submit"
              class="primary small"
              disabled={!props.online || saving() || !name().trim()}
            >
              {saving() ? "Saving…" : "Save"}
            </button>
          </div>
          <Show when={saveError()}>
            {(msg) => (
              <p class="field-error" role="alert">
                {msg()}
              </p>
            )}
          </Show>
        </form>
      </Show>

      <Show when={lastRestore()}>
        {(info) => (
          <div class="history-restore-banner" role="status">
            <p class="history-restore-text">
              Restored “{info().restoredName}”. A safety checkpoint was saved before restoring.
            </p>
            <div class="history-restore-actions">
              <Show when={props.canManage}>
                <button
                  type="button"
                  class="quiet small"
                  disabled={!props.online || reverting()}
                  onClick={() => void doRevertRestore()}
                >
                  {reverting() ? "Reverting…" : "Revert restore"}
                </button>
              </Show>
              <button
                type="button"
                class="quiet small"
                onClick={() => {
                  setLastRestore(undefined)
                  setRevertError(undefined)
                }}
              >
                Dismiss
              </button>
            </div>
            <Show when={revertError()}>
              {(msg) => (
                <p class="field-error" role="alert">
                  {msg()}
                </p>
              )}
            </Show>
          </div>
        )}
      </Show>

      <div class="history-scroll">
        <Show
          when={!selectedId()}
          fallback={
            <div class="history-detail">
              <div class="history-detail-bar">
                <button
                  type="button"
                  class="quiet small"
                  onClick={() => {
                    setSelectedId(undefined)
                    setDetail(undefined)
                    setDetailError(undefined)
                  }}
                >
                  <Icon name="back" /> All checkpoints
                </button>
                <Show when={props.canManage && detail()}>
                  <button
                    type="button"
                    class="primary small"
                    disabled={!props.online}
                    onClick={() => setConfirmRestore(true)}
                  >
                    Restore this version
                  </button>
                </Show>
              </div>

              <Show when={loadingDetail()}>
                <p class="empty pad" aria-busy="true">
                  Loading version…
                </p>
              </Show>
              <Show when={detailError()}>
                {(msg) => (
                  <p class="panel-note bad" role="alert">
                    {msg()}
                  </p>
                )}
              </Show>

              <Show when={detail()}>
                {(d) => (
                  <>
                    <div class="history-detail-meta">
                      <h3>{checkpointLabel(d().checkpoint)}</h3>
                      <div class="history-meta-line">
                        <span class={`history-kind kind-${d().checkpoint.kind}`}>
                          {checkpointKindLabel(d().checkpoint.kind)}
                        </span>
                        <Show when={d().checkpoint.author_name}>
                          {(author) => <span>{author()}</span>}
                        </Show>
                        <time title={new Date(d().checkpoint.created_at * 1000).toLocaleString()}>
                          {formatCheckpointTime(d().checkpoint.created_at)}
                        </time>
                      </div>
                      <p class="history-summary">
                        {changedCount() === 0
                          ? "Matches the current project."
                          : `${changedCount()} ${changedCount() === 1 ? "file differs" : "files differ"} from the current project.`}
                      </p>
                    </div>

                    <ul class="history-files" aria-label="Files in checkpoint">
                      <For each={d().diffs}>
                        {(f) => (
                          <li>
                            <button
                              type="button"
                              class="history-file-btn"
                              aria-pressed={selectedPath() === f.path}
                              onClick={() => setSelectedPath(f.path)}
                            >
                              <span class="history-file-path">{f.path}</span>
                              <span class={`history-status status-${f.status}`}>
                                {fileStatusLabel(f.status)}
                              </span>
                            </button>
                          </li>
                        )}
                      </For>
                    </ul>

                    <Show when={selectedFileDiff()}>
                      {(file) => (
                        <div class="history-file-view">
                          <div class="history-file-view-bar">
                            <span class="history-file-view-path">{file().path}</span>
                            <Show when={file().checkpoint_text !== undefined || file().current_text !== undefined}>
                              <div class="toggles" role="group" aria-label="Version view mode">
                                <button
                                  type="button"
                                  class="toggle"
                                  aria-pressed={viewMode() === "diff"}
                                  onClick={() => setViewMode("diff")}
                                >
                                  Diff
                                </button>
                                <button
                                  type="button"
                                  class="toggle"
                                  aria-pressed={viewMode() === "full"}
                                  onClick={() => setViewMode("full")}
                                >
                                  At checkpoint
                                </button>
                              </div>
                            </Show>
                          </div>

                          <Show
                            when={file().checkpoint_text !== undefined || file().current_text !== undefined}
                            fallback={
                              <p class="panel-note">
                                {file().status === "unchanged"
                                  ? "Binary asset unchanged."
                                  : file().status === "removed"
                                    ? `Binary asset present at checkpoint (${file().checkpoint_hash?.slice(0, 12) ?? ""}), removed since.`
                                    : file().status === "added"
                                      ? `Binary asset added after checkpoint (${file().current_hash?.slice(0, 12) ?? ""}).`
                                      : `Binary asset changed (${file().checkpoint_hash?.slice(0, 12) ?? ""} → ${file().current_hash?.slice(0, 12) ?? ""}).`}
                              </p>
                            }
                          >
                            <Show
                              when={viewMode() === "diff"}
                              fallback={
                                <Show
                                  when={file().checkpoint_text !== undefined}
                                  fallback={
                                    <p class="panel-note">
                                      This file did not exist at this checkpoint.
                                    </p>
                                  }
                                >
                                  <pre class="history-full-text" tabIndex={0} aria-label={`Content of ${file().path} at checkpoint`}>
                                    {file().checkpoint_text}
                                  </pre>
                                </Show>
                              }
                            >
                              <Show
                                when={stats().added > 0 || stats().removed > 0}
                                fallback={
                                  <p class="panel-note">No differences from the current file.</p>
                                }
                              >
                                <p class="history-diff-stats">
                                  <span class="diff-stat-del">−{stats().removed}</span>{" "}
                                  <span class="diff-stat-add">+{stats().added}</span> vs current
                                </p>
                              </Show>
                              <div class="history-diff" role="region" tabIndex={0} aria-label={`Diff of ${file().path}`}>
                                <For each={computedDiff()}>
                                  {(line) => (
                                    <div class={`diff-line ${line.kind}`}>
                                      <span class="diff-gutter" aria-hidden="true">
                                        {line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}
                                      </span>
                                      <span class="diff-text">{line.text || " "}</span>
                                    </div>
                                  )}
                                </For>
                              </div>
                            </Show>
                          </Show>
                        </div>
                      )}
                    </Show>
                  </>
                )}
              </Show>
            </div>
          }
        >
          <Show when={error()}>
            {(msg) => (
              <p class="panel-note bad" role="alert">
                {msg()}
              </p>
            )}
          </Show>
          <Show when={!loading() && checkpoints().length === 0 && !error()}>
            <p class="empty pad">
              No checkpoints yet. Automatic checkpoints are saved after editing sessions, or save one above.
            </p>
          </Show>
          <Show when={loading() && checkpoints().length === 0}>
            <p class="empty pad" aria-busy="true">
              Loading checkpoints…
            </p>
          </Show>
          <ul class="history-list" aria-label="Checkpoints">
            <For each={checkpoints()}>
              {(cp) => (
                <li>
                  <button
                    type="button"
                    class="history-item"
                    onClick={() => void loadDetail(cp.id)}
                  >
                    <span class="history-item-top">
                      <span class="history-item-name">{checkpointLabel(cp)}</span>
                      <span class={`history-kind kind-${cp.kind}`}>
                        {checkpointKindLabel(cp.kind)}
                      </span>
                    </span>
                    <span class="history-item-meta">
                      <Show when={cp.author_name}>
                        {(author) => <span>{author()} · </span>}
                      </Show>
                      <time title={new Date(cp.created_at * 1000).toLocaleString()}>
                        {formatCheckpointTime(cp.created_at)}
                      </time>
                    </span>
                  </button>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </div>

      <Show when={confirmRestore() && detail()}>
        {(d) => (
          <Confirm
            title="Restore this version?"
            text={`This will save a safety checkpoint of the current project first, then restore “${checkpointLabel(d().checkpoint)}” as a live edit. Everyone connected will receive the change, and you can revert to the safety checkpoint from History.`}
            action="Restore version"
            onClose={() => setConfirmRestore(false)}
            run={doRestore}
          />
        )}
      </Show>
    </section>
  )
}
