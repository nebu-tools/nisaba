/**
 * The browser's end of the agent panel: a socket to the server, which passes
 * messages on to the Pi this person runs (crates/nisaba-server/src/http/panel.rs).
 * Pi keeps the conversation; this holds a copy to show.
 */
import { Close } from "./frames"

export interface Entry {
  readonly id: string
  readonly role: "user" | "assistant" | "tool" | "error"
  readonly text: string
  readonly state: "running" | "done" | "failed"
}
export interface Chat {
  /**
   * `connecting`: the server has not said yet. `none`: no Pi is connected. `away`: it was, a moment ago.
   * `closed`: this key does not open the project. `ended`: the session or the membership ended.
   */
  readonly pi: "connecting" | "none" | "away" | "closed" | "ready" | "ended"
  readonly name: string
  readonly model: string | null
  readonly busy: boolean
  readonly entries: readonly Entry[]
  /** Why the last message was not sent. */
  readonly refused: string | null
}
export const emptyChat: Chat = { pi: "connecting", name: "", model: null, busy: false, entries: [], refused: null }

export type PiFrame =
  | { readonly type: "pi"; readonly name: string | null; readonly allowed: boolean }
  | { readonly type: "state"; readonly busy: boolean; readonly model: string | null; readonly messages: readonly Entry[] }
  | { readonly type: "message"; readonly message: Entry }
  | { readonly type: "delta"; readonly id: string; readonly text: string }
  | { readonly type: "busy"; readonly busy: boolean }
  | { readonly type: "refused"; readonly message: string }
  | { readonly type: "ping" }

export function hear(chat: Chat, frame: PiFrame): Chat {
  switch (frame.type) {
    case "pi":
      if (frame.name === null) return { ...chat, busy: false, pi: ["ready", "closed", "away"].includes(chat.pi) ? "away" : "none" }
      return { ...chat, name: frame.name, pi: frame.allowed ? "ready" : "closed" }
    case "state":
      return { ...chat, busy: frame.busy, model: frame.model, entries: frame.messages }
    case "message": {
      const { message } = frame
      const known = chat.entries.some((e) => e.id === message.id)
      return { ...chat, refused: null, entries: known ? chat.entries.map((e) => (e.id === message.id ? message : e)) : [...chat.entries, message] }
    }
    case "delta":
      return { ...chat, entries: chat.entries.map((e) => (e.id === frame.id ? { ...e, text: e.text + frame.text } : e)) }
    case "busy":
      return { ...chat, busy: frame.busy }
    case "refused":
      return { ...chat, refused: frame.message }
    case "ping":
      return chat
  }
}

export interface About {
  readonly path: string
  readonly line: number
  readonly text: string
}
export type Ask = { readonly type: "say"; readonly text: string; readonly path?: string | undefined; readonly about?: About | undefined } | { readonly type: "stop" } | { readonly type: "new" }

const RETRY_MS = [500, 2_000, 5_000, 15_000]
const SILENCE_MS = 60_000
/** How long a Pi that went away may take to come back. Starting a new conversation makes it reconnect. */
export const AWAY_MS = 5_000

export class PiLink {
  chat: Chat = emptyChat
  private ws: WebSocket | undefined
  private retries = 0
  private frame = 0
  private stopped = false
  private timers: { retry?: ReturnType<typeof setTimeout>; silence?: ReturnType<typeof setTimeout>; away?: ReturnType<typeof setTimeout> } = {}

  /** `tell` hears of changes at most once a frame, however fast the text arrives. */
  constructor(
    private readonly project: string,
    private readonly tell: (chat: Chat) => void,
  ) {
    this.connect()
  }

  /** Whether it left; false while the server cannot be reached. */
  ask(ask: Ask): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false
    this.ws.send(JSON.stringify(ask))
    return true
  }

  close() {
    this.stopped = true
    for (const timer of Object.values(this.timers)) clearTimeout(timer)
    cancelAnimationFrame(this.frame)
    this.ws?.close()
  }

  private set(chat: Chat) {
    if (chat === this.chat) return
    if (chat.pi === "away" && this.chat.pi !== "away") this.timers.away = setTimeout(() => this.set({ ...this.chat, pi: "none", entries: [] }), AWAY_MS)
    else if (chat.pi !== "away") clearTimeout(this.timers.away)
    this.chat = chat
    this.frame ||= requestAnimationFrame(() => {
      this.frame = 0
      this.tell(this.chat)
    })
  }

  private connect() {
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/sync/${encodeURIComponent(this.project)}/pi`)
    this.ws = ws
    const heard = () => {
      clearTimeout(this.timers.silence)
      this.timers.silence = setTimeout(() => ws.close(), SILENCE_MS)
    }
    ws.onopen = heard
    ws.onmessage = ({ data }) => {
      heard()
      this.retries = 0
      const frame = JSON.parse(String(data)) as PiFrame
      if (frame.type === "ping") ws.send('{"type":"pong"}')
      else this.set(hear(this.chat, frame))
    }
    ws.onclose = ({ code }) => {
      clearTimeout(this.timers.silence)
      if (this.stopped) return
      if (code === Close.signedOut || code === Close.notFound) return this.set({ ...this.chat, pi: "ended", busy: false })
      this.set({ ...this.chat, pi: "connecting", busy: false })
      this.timers.retry = setTimeout(() => this.connect(), RETRY_MS[Math.min(this.retries++, RETRY_MS.length - 1)])
    }
  }
}
