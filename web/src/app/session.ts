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
const RETRY_MS = 5_000
const RENEW_MS = 12 * 3600 * 1000

const [state, setState] = createSignal<SessionState>({ kind: "loading" })
export const session = state

let askedAt = 0
let retry: ReturnType<typeof setTimeout> | undefined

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
  try {
    const answer = await call("session")
    askedAt = Date.now()
    // An answer without a person forgets them; a failed request does not.
    remember(answer.user)
    setState({ kind: "ready", session: answer, offline: false })
  } catch (error) {
    const message = error instanceof ApiFailure ? error.message : String(error)
    const user = remembered()
    const current = state()
    if (current.kind === "ready" && current.session.user) setState({ ...current, offline: true })
    else if (user) {
      const offline: Session = { user, expires_at: null, setup_needed: false, setup_code_needed: false }
      setState({ kind: "ready", session: offline, offline: true })
    } else setState({ kind: "error", message })
    retry = setTimeout(() => void refreshSession(), RETRY_MS)
  }
}

/** Starts the session: the first request, the renewal and the sign-out hook. */
export function startSession(): void {
  whenSignedOut(() => void refreshSession())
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
  await call(everywhere ? "logout_everywhere" : "logout")
  remember(null)
  await refreshSession()
}
