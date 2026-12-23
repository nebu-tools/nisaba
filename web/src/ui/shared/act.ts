import { Effect, Schema } from "effect"
import { Command } from "effect/ui"
import { ApiFailure } from "../../api/errors"
import { opaque } from "./opaque"

type Outcome = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly message: string }
const words = (e: unknown) => (e instanceof ApiFailure || e instanceof Error ? e.message : String(e))
const Act = Command.make("Act", { args: { name: Schema.String, run: opaque<() => unknown>("Action") } }, ({ run }) =>
  Effect.promise(async (): Promise<Outcome> => {
    try {
      return { ok: true, value: await run() }
    } catch (e) {
      return { ok: false, message: words(e) }
    }
  }),
)
/** Runs something on the studio session and reports how it went, as a message. */
export const act = <A, M, F>(name: string, run: () => A | Promise<A>, ok: (value: A) => M, fail: (message: string) => F) =>
  Act.make({ name, run }).pipe(Command.map((o) => (o.ok ? ok(o.value as A) : fail(o.message))))
/** Goes on with another message, once this one is dealt with. */
export const followUp = <M>(message: M) => act("FollowUp", () => undefined, () => message, () => message)
