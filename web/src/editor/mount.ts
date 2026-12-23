import { Effect, Queue, Schema, Stream } from "effect"
import { Mount } from "effect/ui"
export interface Attachment {
  update(): void
  destroy(): void
}
/** Create once per studio. Change revision to apply refreshed presentation state. */
export function attachment<Event>(name: string, attach: (node: HTMLDivElement, emit: (event: Event) => void) => Attachment) {
  return Mount.makeStream(name, { args: { revision: Schema.Number } }, (node: HTMLDivElement, _, changes) =>
    Stream.callback<Event>((queue) =>
      Effect.gen(function* () {
        const resource = yield* Effect.acquireRelease(
          Effect.sync(() =>
            attach(node, (event) => {
              Queue.offerUnsafe(queue, event)
            }),
          ),
          (r) => Effect.sync(() => r.destroy()),
        )
        yield* Stream.runForEach(changes, () => Effect.sync(() => resource.update()))
      }),
    ),
  )
}
export function editorMount<E>(attach: (node: HTMLDivElement, emit: (event: E) => void) => Attachment) {
  return attachment("StudioEditor", attach)
}
