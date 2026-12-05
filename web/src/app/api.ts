/**
 * The HTTP API. One function, `call`, takes the name of a route from the
 * generated table (api.gen.ts) and gives back its answer, typed. Every
 * refusal is an `ApiFailure` with the server's stable `code`; screens branch
 * on the code and show the server's `message`, never the other way round.
 */
import { ROUTES, type ApiError, type ErrorCode, type Problem, type Routes } from "./api.gen"

/** `unreachable` is the one code the client makes itself: no answer came. */
export type FailureCode = ErrorCode | "unreachable"

/** A refusal: the server's code, its sentence, and what else it sent. */
export class ApiFailure extends Error {
  readonly field: string | undefined
  /** Seconds to wait before the next try, when the server said so. */
  readonly retryAfter: number | undefined
  readonly problems: Problem[] | undefined

  constructor(
    readonly code: FailureCode,
    message: string,
    more: { field?: string | null; retry_after?: number | null; problems?: Problem[] | null } = {},
  ) {
    super(message)
    this.field = more.field ?? undefined
    this.retryAfter = more.retry_after ?? undefined
    this.problems = more.problems ?? undefined
  }
}

type Name = keyof Routes
type Reply<K extends Name> = Routes[K]["reply"][keyof Routes[K]["reply"]]
type PathParams<P extends string> = P extends `${string}{${infer Key}}${infer Rest}` ? Key | PathParams<Rest> : never
type Maybe<Key extends string, T> = [T] extends [never] ? { [P in Key]?: undefined } : { [P in Key]: T }
type Params<K extends Name> = [PathParams<Routes[K]["path"]>] extends [never] ? never : Record<PathParams<Routes[K]["path"]>, string>
export type Args<K extends Name> = Maybe<"params", Params<K>> &
  Maybe<"query", Routes[K]["query"]> &
  Maybe<"body", Routes[K]["body"]> & { signal?: AbortSignal }

let onSignedOut: () => void = () => {}
/** Called when any route answers `not_signed_in`, so the app can show the sign-in screen. */
export function whenSignedOut(listener: () => void): void {
  onSignedOut = listener
}

/** The URL of a route with its path parameters and query filled in. */
export function urlOf<K extends Name>(route: K, params?: Record<string, string>, query?: object | null): string {
  let path: string = ROUTES[route].path
  for (const [key, value] of Object.entries(params ?? {})) path = path.replace(`{${key}}`, encodeURIComponent(value))
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(query ?? {})) if (value != null) search.set(key, String(value))
  const tail = search.toString()
  return tail ? `${path}?${tail}` : path
}

export async function call<K extends Name>(route: K, ...rest: {} extends Args<K> ? [Args<K>?] : [Args<K>]): Promise<Reply<K>> {
  const args = (rest[0] ?? {}) as { params?: Record<string, string>; query?: object; body?: unknown; signal?: AbortSignal }
  const init: RequestInit = { method: ROUTES[route].method }
  if (args.signal) init.signal = args.signal
  if (args.body instanceof Blob || args.body instanceof ArrayBuffer || args.body instanceof Uint8Array) {
    init.body = args.body as BodyInit
    init.headers = { "content-type": "application/octet-stream" }
  } else if (args.body !== undefined) {
    init.body = JSON.stringify(args.body)
    init.headers = { "content-type": "application/json" }
  }
  let res: Response
  try {
    res = await fetch(urlOf(route, args.params, args.query), init)
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error
    throw new ApiFailure("unreachable", "The server could not be reached. Check your connection and try again.")
  }
  const json = (res.headers.get("content-type") ?? "").includes("json")
  if (!res.ok) {
    const body = json ? ((await res.json().catch(() => null)) as ApiError | null) : null
    if (body?.code === "not_signed_in") onSignedOut()
    // An answer that is not the server's error shape comes from something in between, such as a proxy.
    throw body?.code
      ? new ApiFailure(body.code, body.message, body)
      : new ApiFailure("unreachable", `The server could not be reached (HTTP ${res.status}).`)
  }
  if (res.status === 204) return undefined as Reply<K>
  return (json ? await res.json() : await res.blob()) as Reply<K>
}

/** Today's local calendar date as YYYY-MM-DD; exports use it (DESIGN.md section 8). */
export function localDate(now = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, "0")
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}
