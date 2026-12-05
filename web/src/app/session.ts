/**
 * Who is signed in. One signal holds the answer of `GET /api/session`; the
 * app picks its screen from it.
 *
 * - The request is made at start and again at least twice a day while the
 *   page stays open, which renews the session (DESIGN.md section 6).
 * - Any route that answers `not_signed_in` asks again, so an ended session
 *   shows the sign-in screen.
 * - When the server cannot be reached and this device remembers who was
 *   signed in, the app starts for that person from the device's copy and
 *   keeps asking. Nothing the server guards is shown: only what IndexedDB
 *   already holds for that account.
 */
import { createSignal } from "solid-js"
import { ApiFailure, call, whenSignedOut } from "./api"
import type { Session, User } from "./api.gen"

export type SessionState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  /** `offline` is true when `session` comes from this device, not from the server. */
  | { kind: "ready"; session: Session; offline: boolean }

const REMEMBERED = "nisaba.user"
const CHANNEL = "nisaba.session"
const RETRY_MS = 5_000
const RENEW_MS = 12 * 3600 * 1000

const [state, setState] = createSignal<SessionState>({ kind: "loading" })
export const session = state

let askedAt = 0
let requestSeq = 0
let retry: ReturnType<typeof setTimeout> | undefined
let channel: BroadcastChannel | undefined

function broadcastUser(user: User | null): void {
  try {
    channel?.postMessage({ userId: user?.id ?? null })
  } catch {
    // Channel unavailable; the localStorage storage event still notifies other tabs.
  }
}

function handleCrossTabUser(otherUserId: string | null): void {
  const currentId = currentUser()?.id ?? null
  if (state().kind === "ready" && otherUserId === currentId) return
  requestSeq++
  if (otherUserId === null) {
    setState({
      kind: "ready",
      session: { user: null, expires_at: null, setup_needed: false, setup_code_needed: false, oidc_enabled: false },
      offline: false,
    })
  } else {
    setState({ kind: "loading" })
  }
  void refreshSession()
}

function remembered(): User | undefined {
  try {
    const raw = localStorage.getItem(REMEMBERED)
    return raw ? (JSON.parse(raw) as User) : undefined
  } catch {
    return undefined
  }
}

function remember(user: User | null): void {
  try {
    if (user) localStorage.setItem(REMEMBERED, JSON.stringify(user))
    else localStorage.removeItem(REMEMBERED)
  } catch {
    // Storage is off; the app then needs the server to start.
  }
}

/** Asks the server who is signed in. Safe to call at any time. */
export async function refreshSession(): Promise<void> {
  clearTimeout(retry)
  const seq = ++requestSeq
  try {
    const prevId = currentUser()?.id ?? null
    const answer = await call("session")
    if (seq !== requestSeq) return
    askedAt = Date.now()
    // An answer without a person forgets them; a failed request does not.
    remember(answer.user)
    setState({ kind: "ready", session: answer, offline: false })
    if ((answer.user?.id ?? null) !== prevId) broadcastUser(answer.user)
  } catch (error) {
    if (seq !== requestSeq) return
    const message = error instanceof ApiFailure ? error.message : String(error)
    const user = remembered()
    const current = state()
    if (current.kind === "ready" && current.session.user) setState({ ...current, offline: true })
    else if (user) {
      const offline: Session = { user, expires_at: null, setup_needed: false, setup_code_needed: false, oidc_enabled: false }
      setState({ kind: "ready", session: offline, offline: true })
    } else setState({ kind: "error", message })
    retry = setTimeout(() => void refreshSession(), RETRY_MS)
  }
}

/** Starts the session: the first request, the renewal and the sign-out hook. */
export function startSession(): void {
  whenSignedOut(() => void refreshSession())
  if (typeof BroadcastChannel !== "undefined") {
    channel?.close()
    channel = new BroadcastChannel(CHANNEL)
    channel.onmessage = (event: MessageEvent<{ userId?: string | null }>) => {
      if (event.data && "userId" in event.data) handleCrossTabUser(event.data.userId ?? null)
    }
  }
  window.addEventListener("storage", (event: StorageEvent) => {
    if (event.key !== REMEMBERED && event.key !== null) return
    let otherId: string | null = null
    if (event.newValue) {
      try {
        otherId = (JSON.parse(event.newValue) as User).id ?? null
      } catch {
        otherId = null
      }
    }
    handleCrossTabUser(otherId)
  })
  void refreshSession()
  const renew = (): void => {
    if (Date.now() - askedAt > RENEW_MS) void refreshSession()
  }
  setInterval(renew, 3600 * 1000)
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && renew())
  window.addEventListener("online", () => state().kind === "ready" && (state() as { offline: boolean }).offline && void refreshSession())
}

export const currentUser = (): User | undefined => {
  const s = state()
  return s.kind === "ready" ? (s.session.user ?? undefined) : undefined
}

/** True while the app runs from this device's copy because the server did not answer. */
export const serverUnreachable = (): boolean => {
  const s = state()
  return s.kind === "ready" && s.offline
}

export async function signOut(everywhere = false): Promise<void> {
  clearTimeout(retry)
  requestSeq++
  await call(everywhere ? "logout_everywhere" : "logout")
  remember(null)
  broadcastUser(null)
  await refreshSession()
}
