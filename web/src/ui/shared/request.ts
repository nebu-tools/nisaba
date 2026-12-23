/** Server calls as screens use them: an answer, or a problem with words and perhaps a field. */
import { Effect, Schema } from "effect"
import { call, type ApiFailure, type Args, type Reply } from "../../api/client"
import type { Routes } from "../../api/api.gen"

export const Problem = Schema.Struct({ code: Schema.String, message: Schema.String, field: Schema.NullOr(Schema.String) })
export type Problem = typeof Problem.Type
export const problemOf = (e: ApiFailure): Problem => ({ code: e.code, message: e.message, field: e.field ?? null })
export const problem = (message: string, field: string | null = null): Problem => ({ code: "local", message, field })

/** Calls a route and turns both outcomes into messages. */
export function request<K extends keyof Routes, A, B>(
  route: K,
  args: Args<K>,
  on: { readonly ok: (reply: Reply<K>) => A; readonly fail: (problem: Problem) => B },
): Effect.Effect<A | B> {
  // `call` makes its second argument optional for routes that take nothing; here it is always given.
  const run = call as (route: K, args: Args<K>) => Effect.Effect<Reply<K>, ApiFailure>
  return run(route, args).pipe(Effect.match({ onSuccess: on.ok, onFailure: (e) => on.fail(problemOf(e)) }))
}
/** The message for one field of a form, or null. */
export const at = (p: Problem | null, field: string) => (p?.field === field ? p.message : null)
/** The message that belongs to no field on screen. */
export const general = (p: Problem | null, ...fields: string[]) => (p && !(p.field && fields.includes(p.field)) ? p.message : null)
