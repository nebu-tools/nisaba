/**
 * The Review panel: tracked-change suggestions and comment threads (DESIGN.md §5 & §9).
 */
import { For, Show, createMemo, createSignal, type JSX } from "solid-js"
import type { CommentMessage, CommentThread, SuggestionSpan } from "../sync/review"
import { Icon } from "./ui"

export interface DraftComment {
  fileId: string
  filePath: string
  from: number
  to: number
  quote: string
}

export function ReviewPanel(props: {
  suggestions: () => SuggestionSpan[]
  threads: () => CommentThread[]
  me: string
  canAccept: boolean
  canComment: boolean
  activeThread: () => string | undefined
  draft: () => DraftComment | undefined
  authorName: (id: string) => string
  open: (fileId: string, range?: { from: number; to: number }) => void
  onSelectThread: (id: string | undefined) => void
  onStartComment: () => void
  onCancelDraft: () => void
  onCreateThread: (body: string) => void
  onReply: (threadId: string, body: string) => void
  onEditMessage: (threadId: string, messageId: string, body: string) => void
  onSetResolved: (threadId: string, resolved: boolean) => void
  onAccept: (span: SuggestionSpan) => void
  onReject: (span: SuggestionSpan) => void
  onAcceptAll: () => void
  onRejectAll: () => void
}): JSX.Element {
  const [filter, setFilter] = createSignal<"open" | "resolved">("open")
  const [draftBody, setDraftBody] = createSignal("")
  const [replyFor, setReplyFor] = createSignal<string>()
  const [replyBody, setReplyBody] = createSignal("")
  const [editing, setEditing] = createSignal<{ threadId: string; messageId: string; body: string }>()

  const visibleThreads = createMemo(() =>
    props.threads().filter((t) => (filter() === "open" ? !t.resolved : t.resolved)),
  )
  const anchoredThreads = createMemo(() => visibleThreads().filter((t) => !t.removed))
  const removedThreads = createMemo(() => visibleThreads().filter((t) => t.removed))
  const openCount = createMemo(() => props.threads().filter((t) => !t.resolved).length)
  const resolvedCount = createMemo(() => props.threads().filter((t) => t.resolved).length)

  const submitDraft = (e: Event): void => {
    e.preventDefault()
    const body = draftBody().trim()
    if (!body) return
    props.onCreateThread(body)
    setDraftBody("")
  }

  const submitReply = (e: Event, threadId: string): void => {
    e.preventDefault()
    const body = replyBody().trim()
    if (!body) return
    props.onReply(threadId, body)
    setReplyBody("")
    setReplyFor(undefined)
  }

  const submitEdit = (e: Event): void => {
    e.preventDefault()
    const cur = editing()
    if (!cur) return
    const body = cur.body.trim()
    if (!body) return
    props.onEditMessage(cur.threadId, cur.messageId, body)
    setEditing(undefined)
  }

  const canResolve = (t: CommentThread): boolean => props.canAccept || t.messages[0]?.author === props.me

  const renderThread = (t: CommentThread): JSX.Element => (
    <article class="review-card thread-card" classList={{ active: props.activeThread() === t.id, resolved: t.resolved }}>
      <div class="review-card-top">
        <button
          type="button"
          class="review-jump"
          disabled={t.removed}
          onClick={() => {
            props.onSelectThread(t.id)
            if (!t.removed) props.open(t.fileId, { from: t.start, to: t.end })
          }}
        >
          <span class="review-where">{t.filePath ?? "Deleted file"}</span>
          <Show when={t.quote}>
            <span class="review-quote">“{snippet(t.quote, 90)}”</span>
          </Show>
        </button>
        <Show when={canResolve(t)}>
          <button
            type="button"
            class="quiet small"
            onClick={() => props.onSetResolved(t.id, !t.resolved)}
          >
            {t.resolved ? "Reopen" : "Resolve"}
          </button>
        </Show>
      </div>

      <ul class="thread-messages">
        <For each={t.messages}>
          {(m: CommentMessage) => (
            <li class="thread-message">
              <div class="thread-meta">
                <strong>{props.authorName(m.author)}</strong>
                <span class="thread-time">
                  {formatTime(m.time)}
                  <Show when={m.edited}> · edited</Show>
                </span>
                <Show when={props.canComment && m.author === props.me && editing()?.messageId !== m.id}>
                  <button
                    type="button"
                    class="ghost small"
                    onClick={() => setEditing({ threadId: t.id, messageId: m.id, body: m.body })}
                  >
                    Edit
                  </button>
                </Show>
              </div>
              <Show
                when={editing()?.threadId === t.id && editing()?.messageId === m.id}
                fallback={<p class="thread-body">{m.body}</p>}
              >
                <form class="thread-form" onSubmit={submitEdit}>
                  <textarea
                    rows={2}
                    aria-label="Edit comment"
                    value={editing()!.body}
                    onInput={(e) => setEditing({ ...editing()!, body: e.currentTarget.value })}
                  />
                  <div class="thread-form-actions">
                    <button type="submit" class="primary small">
                      Save
                    </button>
                    <button type="button" class="quiet small" onClick={() => setEditing(undefined)}>
                      Cancel
                    </button>
                  </div>
                </form>
              </Show>
            </li>
          )}
        </For>
      </ul>

      <Show when={props.canComment}>
        <Show
          when={replyFor() === t.id}
          fallback={
            <button
              type="button"
              class="quiet small reply-trigger"
              onClick={() => {
                setReplyFor(t.id)
                setReplyBody("")
              }}
            >
              Reply
            </button>
          }
        >
          <form class="thread-form" onSubmit={(e) => submitReply(e, t.id)}>
            <textarea
              rows={2}
              aria-label="Reply to comment"
              placeholder="Write a reply…"
              value={replyBody()}
              onInput={(e) => setReplyBody(e.currentTarget.value)}
            />
            <div class="thread-form-actions">
              <button type="submit" class="primary small" disabled={!replyBody().trim()}>
                Reply
              </button>
              <button type="button" class="quiet small" onClick={() => setReplyFor(undefined)}>
                Cancel
              </button>
            </div>
          </form>
        </Show>
      </Show>
    </article>
  )

  return (
    <section class="panel review-panel" aria-label="Review">
      <header class="panel-head">
        <h2>Review</h2>
        <Show when={props.canComment}>
          <button type="button" class="quiet small" onClick={() => props.onStartComment()}>
            <Icon name="plus" /> Comment
          </button>
        </Show>
      </header>

      <div class="review-scroll">
        <Show when={props.draft()}>
          {(d) => (
            <form class="review-card draft-card" onSubmit={submitDraft}>
              <p class="review-where">{d().filePath}</p>
              <Show when={d().quote}>
                <p class="review-quote">“{snippet(d().quote, 90)}”</p>
              </Show>
              <textarea
                rows={3}
                aria-label="New comment"
                placeholder="Write a comment…"
                autofocus
                value={draftBody()}
                onInput={(e) => setDraftBody(e.currentTarget.value)}
              />
              <div class="thread-form-actions">
                <button type="submit" class="primary small" disabled={!draftBody().trim()}>
                  Comment
                </button>
                <button
                  type="button"
                  class="quiet small"
                  onClick={() => {
                    setDraftBody("")
                    props.onCancelDraft()
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </Show>

        <section class="review-section" aria-label="Suggestions">
          <header class="review-section-head">
            <h3>
              Suggestions <span class="count">{props.suggestions().length}</span>
            </h3>
            <Show when={props.canAccept && props.suggestions().length > 0}>
              <div class="review-bulk">
                <button type="button" class="quiet small" onClick={() => props.onAcceptAll()}>
                  Accept all
                </button>
                <button type="button" class="quiet small" onClick={() => props.onRejectAll()}>
                  Reject all
                </button>
              </div>
            </Show>
          </header>

          <Show
            when={props.suggestions().length > 0}
            fallback={<p class="empty pad">No suggestions yet.</p>}
          >
            <ul class="review-list">
              <For each={props.suggestions()}>
                {(s) => (
                  <li>
                    <div class="review-card sug-card">
                      <button
                        type="button"
                        class="review-jump"
                        onClick={() => props.open(s.fileId, { from: s.from, to: s.to })}
                      >
                        <span class="sug-meta">
                          <span class={`sug-badge sug-${s.kind}`}>{s.kind === "ins" ? "Inserted" : "Deleted"}</span>
                          <span class="sug-author">{props.authorName(s.author)}</span>
                        </span>
                        <span class="review-where">{s.filePath}</span>
                        <span class={`sug-snippet sug-snippet-${s.kind}`}>{snippet(s.text, 100)}</span>
                      </button>
                      <Show when={props.canAccept}>
                        <div class="sug-actions">
                          <button
                            type="button"
                            class="quiet small"
                            aria-label={`Accept ${s.kind === "ins" ? "insertion" : "deletion"}: ${snippet(s.text, 30)}`}
                            onClick={() => props.onAccept(s)}
                          >
                            <Icon name="check" /> Accept
                          </button>
                          <button
                            type="button"
                            class="quiet small"
                            aria-label={`Reject ${s.kind === "ins" ? "insertion" : "deletion"}: ${snippet(s.text, 30)}`}
                            onClick={() => props.onReject(s)}
                          >
                            <Icon name="close" /> Reject
                          </button>
                        </div>
                      </Show>
                    </div>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </section>

        <section class="review-section" aria-label="Comments">
          <header class="review-section-head">
            <h3>
              Comments <span class="count">{openCount()}</span>
            </h3>
            <div class="toggles" role="group" aria-label="Filter comments">
              <button type="button" class="toggle" aria-pressed={filter() === "open"} onClick={() => setFilter("open")}>
                Open ({openCount()})
              </button>
              <button type="button" class="toggle" aria-pressed={filter() === "resolved"} onClick={() => setFilter("resolved")}>
                Resolved ({resolvedCount()})
              </button>
            </div>
          </header>

          <Show
            when={visibleThreads().length > 0}
            fallback={
              <p class="empty pad">
                {filter() === "open" ? "No open comments. Select text and choose Comment." : "No resolved comments."}
              </p>
            }
          >
            <div class="review-list">
              <For each={anchoredThreads()}>{renderThread}</For>
            </div>
            <Show when={removedThreads().length > 0}>
              <div class="removed-bucket" aria-label="Text removed">
                <h4 class="removed-head">Text removed</h4>
                <div class="review-list">
                  <For each={removedThreads()}>{renderThread}</For>
                </div>
              </div>
            </Show>
          </Show>
        </section>
      </div>
    </section>
  )
}

function snippet(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat || "(whitespace)"
}

function formatTime(ms: number): string {
  if (!ms) return ""
  try {
    return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(new Date(ms))
  } catch {
    return ""
  }
}
