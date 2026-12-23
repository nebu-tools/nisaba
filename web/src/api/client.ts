/**
 * The HTTP API. One function, `call`, takes the name of a route from the
 * generated table (api.gen.ts) and gives back its answer, typed. Every
 * refusal is an `ApiFailure` with the server's stable `code`; screens branch
 * on the code and show the server's `message`, never the other way round.
 */
import { ROUTES, type ApiError, type Routes } from "./api.gen"

import { Effect } from "effect"
import { ApiFailure } from "./errors"
export { ApiFailure } from "./errors"
export { fetchOk } from "../compiler/apply"

type Name = keyof Routes
export type Reply<K extends Name> = Routes[K]["reply"][keyof Routes[K]["reply"]]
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

async function request<K extends Name>(route: K, arg: Args<K> | undefined, signal: AbortSignal): Promise<Reply<K>> {
  const args = (arg ?? {}) as { params?: Record<string, string>; query?: object; body?: unknown; signal?: AbortSignal }
  const init: RequestInit = { method: ROUTES[route].method }
  init.signal = args.signal ? AbortSignal.any([args.signal, signal]) : signal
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
      ? new ApiFailure(body.code, body.message, { ...body, retry_after: body.retry_after ?? retryAfter(res) })
      : new ApiFailure("unreachable", `The server could not be reached (HTTP ${res.status}).`)
  }
  if (res.status === 204) return undefined as Reply<K>
  if (["project_archive", "asset_get", "export", "font_file", "package"].includes(route) || ROUTES[route].path === "/")
    return (await res.blob()) as Reply<K>
  return (await res.json()) as Reply<K>
}

/** Today's local calendar date as YYYY-MM-DD; exports use it (DESIGN.md section 8). */
export function localDate(now = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, "0")
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}
function retryAfter(res: Response) {
  const value = res.headers.get("Retry-After")
  if (!value) return null
  const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000)
  return Number.isFinite(seconds) ? Math.max(0, seconds) : null
}
export function call<K extends Name>(route: K, ...rest: {} extends Args<K> ? [Args<K>?] : [Args<K>]) {
  return Effect.tryPromise({
    try: (signal) => request(route, rest[0], signal),
    catch: (e) => (e instanceof ApiFailure ? e : new ApiFailure("unreachable", "Invalid or interrupted server response.")),
  })
}
