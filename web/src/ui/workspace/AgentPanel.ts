/** A chat with the Pi this person runs, beside the paper. What is selected in the source goes along with a message. */
import { Effect, Queue, Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import type { AgentAccess, AgentKey } from "../../api/api.gen"
import { emptyChat, PiLink, type About, type Ask, type Chat, type Entry } from "../../sync/pi"
import type { StudioSession } from "../../workspace/session"
import { accessName, panelCommands } from "../screens/Agents"
import { act } from "../shared/act"
import { button, errorLine, iconButton, segmented, textArea, waiting } from "../shared/controls"
import { copyText, focusOn, painted } from "../shared/dom"
import { firstWords } from "../shared/format"
import { icon } from "../shared/icons"
import { announce, failure } from "../shared/notifications"
import { opaque } from "../shared/opaque"
import { Problem, request } from "../shared/request"
import type { Snapshot } from "./notes"
import { lineOf } from "./Problems"
import { Cursor } from "./WhereAmI"

const Access = Schema.Literals(["suggest", "full"])
const Message = UiSchema.TaggedEnum({
  Linked: { link: opaque<PiLink>("PiLink") },
  Heard: { chat: opaque<Chat>("Chat") },
  Typed: { value: Schema.String },
  Send: {},
  Sent: { sent: Schema.Boolean },
  Stop: {},
  New: {},
  Drop: { place: Schema.String },
  Access: { value: Access },
  MakeKey: {},
  Made: { key: opaque<AgentKey>("AgentKey") },
  Failed: { problem: Problem },
  Copy: {},
  Copied: { done: Schema.Boolean },
  Close: {},
  Said: {},
})
const MakeKey = Command.make("MakePiKey", { args: { access: Access } }, ({ access }) =>
  request("agent_create", { body: { name: "Pi", access } }, { ok: (key) => Message.Made({ key }), fail: (problem) => Message.Failed({ problem }) }),
)
const Copy = Command.make("CopyPiCommand", { args: { text: Schema.String } }, ({ text }) => copyText(text).pipe(Effect.map((done) => Message.Copied({ done }))))

const linkOf = (project: string) =>
  Subscription.make("pi", [project], () =>
    Stream.callback<typeof Message.Type>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const link = new PiLink(project, (chat) => Queue.offerUnsafe(queue, Message.Heard({ chat })))
          Queue.offerUnsafe(queue, Message.Linked({ link }))
          return link
        }),
        (link) => Effect.sync(() => link.close()),
      ).pipe(Effect.andThen(Effect.never)),
    ),
  )
/** Keeps the newest line in view, unless the person scrolled up to read. */
const follow = (always: boolean) => {
  const log = typeof document === "undefined" ? null : document.querySelector("#agent-log")
  const near = always || !log || log.scrollHeight - log.scrollTop - log.clientHeight < 60
  return act(
    "Follow",
    async () => {
      if (!near) return
      await painted()
      const now = document.querySelector("#agent-log")
      if (now) now.scrollTop = now.scrollHeight
    },
    () => Component.noop,
    () => Component.noop,
  )
}

/** The passage selected in the source, if any. */
export function selectionOf(studio: Pick<StudioSession, "read">, snap: Pick<Snapshot, "files">, cursor: typeof Cursor.Type | null): (About & { place: string }) | undefined {
  if (!cursor || cursor.range.from === cursor.range.to) return undefined
  const { fileId, from, to } = cursor.range
  const path = snap.files.find((f) => f.id === fileId)?.path
  const source = studio.read(fileId)
  const text = source?.slice(from, to)
  if (path === undefined || source === undefined || !text?.trim()) return undefined
  return { path, line: lineOf(source, from), text, place: `${fileId}:${from}:${to}` }
}
const doing: Record<string, string> = {
  list_projects: "Lists the projects",
  open_project: "Looks at the project",
  read_file: "Reads",
  search: "Searches for",
  get_review: "Reads the comments and suggestions",
  get_highlights: "Looks at the highlighted text",
  edit_file: "Edits",
  create_file: "Creates",
  move_file: "Moves",
  delete_file: "Deletes",
  add_comment: "Comments on",
  reply_to_comment: "Replies to a comment",
  edit_comment: "Rewords a comment",
  resolve_comment: "Resolves a comment",
  decide_suggestions: "Decides on suggestions",
  check: "Typesets the paper",
  list_versions: "Lists the versions",
  read_version: "Reads a version",
  save_version: "Saves a version",
  restore_version: "Restores a version",
}
export function stepOf({ text }: Pick<Entry, "text">): string {
  const [tool = "", ...rest] = text.split(" ")
  return [doing[tool] ?? tool, ...rest].join(" ")
}

export const AgentPanel = Html.component({
  name: "AgentPanel",
  props: Schema.Struct({
    project: Schema.String,
    studio: opaque<StudioSession>("Studio"),
    snap: opaque<Snapshot>("Snapshot"),
    cursor: Schema.NullOr(Cursor),
    phone: Schema.Boolean,
  }),
  model: Schema.Struct({
    link: Schema.NullOr(opaque<PiLink>("PiLink")),
    chat: opaque<Chat>("Chat"),
    draft: Schema.String,
    /** The selection the person chose not to send. */
    dropped: Schema.String,
    access: Access,
    key: Schema.NullOr(opaque<AgentKey>("AgentKey")),
    copied: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  events: UiSchema.TaggedEnum({ Closed: {} }),
}).make({
  init: ($) => $.set({ link: null, chat: emptyChat, draft: "", dropped: "", access: "suggest", key: null, copied: false, problem: null }).run(focusOn("#agent-heading")),
  subscriptions: ({ props }) => [linkOf(props.project)],
  update: {
    Linked: ($, { link }) => $.evolve({ link }),
    Heard: ($, { chat }) => {
      const was = $.model.chat
      const arrived = chat.pi === "ready" && was.pi !== "ready"
      const next = $.evolve({ chat, ...(arrived ? { key: null } : {}) }).run(follow(false))
      if (arrived && was.pi !== "away") return next.run(focusOn("#agent-text"))
      const last = chat.entries.at(-1)
      return was.busy && !chat.busy && last ? next.run(announce(last.role === "error" ? `Pi failed: ${last.text}` : `Pi answered: ${last.text}`)) : next
    },
    Typed: ($, { value }) => $.evolve({ draft: value }),
    Send: ($) => {
      const { link, draft, dropped, chat } = $.model
      const { studio, snap, cursor } = $.props
      if (!link || !draft.trim() || chat.pi !== "ready") return $.model
      const found = selectionOf(studio, snap, cursor)
      const about = found && found.place !== dropped ? { path: found.path, line: found.line, text: found.text } : undefined
      const ask: Ask = { type: "say", text: draft.trim(), path: snap.files.find((f) => f.id === snap.fileId)?.path, about }
      return $.evolve({}).run(act("Send", () => link.ask(ask), (sent) => Message.Sent({ sent }), () => Message.Sent({ sent: false })))
    },
    Sent: ($, { sent }) => (sent ? $.evolve({ draft: "" }).run(follow(true)) : $.evolve({}).run(failure("The message was not sent", "The server cannot be reached."))),
    Stop: ($) => $.evolve({}).run(act("Stop", () => $.model.link?.ask({ type: "stop" }), () => Message.Said(), () => Message.Said()), focusOn("#agent-text")),
    New: ($) => $.evolve({}).run(act("New", () => $.model.link?.ask({ type: "new" }), () => Message.Said(), () => Message.Said()), focusOn("#agent-text")),
    Drop: ($, { place }) => $.evolve({ dropped: place }).run(focusOn("#agent-text")),
    Access: ($, { value }) => $.evolve({ access: value }),
    MakeKey: ($) => $.evolve({ problem: null }).run(MakeKey.make({ access: $.model.access })),
    Made: ($, { key }) => $.evolve({ key, copied: false }).run(focusOn("#agent-copy")),
    Failed: ($, { problem }) => $.evolve({ problem }),
    Copy: ($) => ($.model.key ? $.evolve({}).run(Copy.make({ text: panelCommands($.model.key) })) : $.model),
    Copied: ($, { done }) =>
      done ? $.evolve({ copied: true }).run(announce("Copied.")) : $.evolve({}).run(failure("The browser did not allow copying", "Select the text and copy it yourself.")),
    Close: ($) => $.evolve({}).emit({ _tag: "Closed" }),
    Said: ($) => $.model,
  },
  view: (h, m) => {
    const { chat } = m
    const { studio, snap, cursor, phone } = h.props
    const found = selectionOf(studio, snap, cursor)
    const about = found && found.place !== m.dropped ? found : undefined
    const entry = (e: Entry) => {
      switch (e.role) {
        case "tool":
          return h.li
            .key(e.id)
            .class("flex items-start gap-1.5 text-note text-ink-2")
            .children(
              icon(h, e.state === "failed" ? "warning" : e.state === "done" ? "check" : "more"),
              h.span.class("min-w-0 break-words").children(stepOf(e), e.state === "failed" && " (did not work)"),
            )
        case "error":
          return h.li.key(e.id).class("flex items-start gap-1.5 text-bad").children(icon(h, "warning"), h.span.class("min-w-0 break-words").children(e.text))
        default:
          return h.li
            .key(e.id)
            .class("break-words whitespace-pre-wrap", e.role === "user" && "ml-8 self-end rounded-note bg-accent-soft px-3 py-2")
            .children(h.span.class("sr-only").children(e.role === "user" ? "You: " : "Pi: "), e.text)
      }
    }
    const setup = () => [
      chat.pi === "closed"
        ? h.p.children(`The key of ${chat.name} does not open this project. Make a new key and start Pi with it.`)
        : h.p.children("Chat with your own Pi, next to the paper. It sees the project, the comments and what you highlight."),
      h.p.class("text-ink-2").children("Pi runs on your computer, with your own plan or API key. Nisaba never sees that login. In this chat it can use Nisaba, but not your files or your shell."),
      ...(m.key
        ? [
            h.p.class("text-ink-2").children("Run this in a terminal, and leave it open. The key is shown only now."),
            h.pre.class("rounded-control bg-sunken p-2 font-source text-note break-all whitespace-pre-wrap select-all").attrs({ tabindex: "0", "aria-label": "Commands to start Pi" }).children(panelCommands(m.key)),
            h.div.class("flex").children(button(h, { label: m.copied ? "Copied" : "Copy", id: "agent-copy", icon: m.copied ? "check" : "link", variant: "primary", onPress: Message.Copy() })),
            waiting(h, "Waiting for your Pi…"),
            h.p.class("text-note text-ink-2").children("Pi is not installed? Get it from pi.dev, then type /login in it once."),
          ]
        : [
            segmented<typeof Message.Type, AgentAccess>(h, {
              key: "access",
              label: "What Pi may do",
              value: m.access,
              items: [
                { value: "suggest", label: accessName.suggest },
                { value: "full", label: accessName.full },
              ],
              onPick: (value) => Message.Access({ value }),
            }),
            h.div.class("flex").children(button(h, { label: "Set up Pi", variant: "primary", busy: h.isRunning(MakeKey), onPress: Message.MakeKey() })),
            h.p.class("text-note text-ink-2").children("Set it up before? Start Pi again with the same command. You find and revoke its key under Account, Agents."),
          ]),
      m.problem && errorLine(h, m.problem.message),
    ]
    const talk = () => [
      h.ol
        .id("agent-log")
        .class("flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3")
        .attrs({ tabindex: "0", "aria-label": "Conversation with Pi", "aria-busy": chat.busy ? "true" : "false" })
        .children(
          chat.entries.length === 0 && h.li.key("empty").class("text-ink-2").children("Ask about the paper, or highlight a passage in the source and say what to do with it."),
          chat.entries.map(entry),
          chat.busy && chat.entries.at(-1)?.state !== "running" && h.li.key("busy").class("late text-ink-2").children("Pi is thinking…"),
        ),
      h.div.class("flex shrink-0 flex-col gap-2 border-t border-line p-3").children(
        about &&
          h.div.class("flex items-center gap-1.5 rounded-control bg-sunken pl-2 text-note").children(
            h.span
              .id("agent-about")
              .class("min-w-0 flex-1 truncate")
              .attr("title", about.text)
              .children(`Line ${about.line}: ${firstWords(about.text, 12)}`),
            iconButton(h, { icon: "close", label: "Do not send the highlighted text", onPress: Message.Drop({ place: about.place }) }),
          ),
        textArea(h, {
          id: "agent-text",
          label: "Message to Pi",
          hideLabel: true,
          value: m.draft,
          placeholder: "Message to Pi",
          describedBy: about ? "agent-about" : undefined,
          onUpdate: (value) => Message.Typed({ value }),
          onSubmit: Message.Send(),
          onCancel: Message.Close(),
        }),
        chat.refused && errorLine(h, chat.refused),
        h.div.class("flex items-center gap-1.5").children(
          h.span.class("flex-1 text-note text-ink-2").children("Ctrl+Enter to send"),
          chat.busy && button(h, { label: "Stop", small: true, onPress: Message.Stop() }),
          button(h, { label: "Send", small: true, variant: "primary", disabled: chat.pi !== "ready" || !m.draft.trim(), onPress: Message.Send() }),
        ),
      ),
    ]
    const talking = chat.pi === "ready" || chat.pi === "away" || (chat.pi === "connecting" && chat.entries.length > 0)
    return h.aside
      .id("agent-panel")
      .class(
        "absolute z-7 flex flex-col border-line-strong bg-raised shadow-float",
        phone ? "inset-0" : "right-3 bottom-3 h-[min(36rem,calc(100%-1.5rem))] w-92 max-w-[calc(100%-1.5rem)] rounded-note border",
      )
      .attr("aria-labelledby", "agent-heading")
      .children(
        h.div.class("flex shrink-0 items-center gap-1.5 border-b border-line py-1.5 pr-1.5 pl-3").children(
          h.div.class("min-w-0 flex-1").children(
            h.h2.id("agent-heading").class("truncate font-bold").attr("tabindex", "-1").children(talking && chat.name ? chat.name : "Agent"),
            talking && h.p.class("truncate text-note text-ink-2").children(chat.pi === "ready" ? (chat.model ?? "No model chosen in Pi") : "Reconnecting…"),
          ),
          talking && chat.entries.length > 0 && button(h, { label: "New chat", small: true, variant: "quiet", onPress: Message.New() }),
          iconButton(h, { icon: "close", label: "Close the agent panel", onPress: Message.Close() }),
        ),
        ...(talking
          ? talk()
          : [
              h.div.class("flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3").children(
                chat.pi === "connecting" ? waiting(h, "Connecting…") : chat.pi === "ended" ? h.p.children("Your session ended. Sign in again to use the agent panel.") : setup(),
              ),
            ]),
      )
  },
})
