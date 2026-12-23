/** One studio session per visit: acquired when the workspace opens, released when it closes. */
import { Effect, Queue, Schema, Stream } from "effect"
import { Subscription } from "effect/ui"
import type { Project } from "../../api/api.gen"
import type { Identity } from "../../sync/session"
import { StudioSession } from "../../workspace/session"
import type { Snapshot } from "./notes"

export interface Visit {
  readonly project: Project
  readonly me: Identity
  readonly names: Readonly<Record<string, string>>
  /** From the address: the manuscript to show and the file to open. */
  readonly entry: string | undefined
  readonly file: string | undefined
}
export type Told =
  | { readonly type: "opened"; readonly studio: StudioSession; readonly snap: Snapshot }
  | { readonly type: "changed"; readonly snap: Snapshot }
  | { readonly type: "pages"; readonly count: number }
  | { readonly type: "error"; readonly message: string }

/** Follows the session. Many changes in one frame arrive as one snapshot. */
export const studioOf = <M>(visit: Visit, tell: (told: Told) => M) =>
  Subscription.make("studio", [visit.project.id, visit.me.id], () =>
    Stream.callback<M>((queue) =>
      Effect.gen(function* () {
        const studio = yield* StudioSession.scoped(visit.project, visit.me)
        const say = (told: Told) => Queue.offerUnsafe(queue, tell(told))
        for (const [id, name] of Object.entries(visit.names)) studio.names.set(id, name)
        if (visit.entry) studio.setEntry(visit.entry)
        // The first text to show: what the address names, else the manuscript itself.
        let opened = false
        const open = (snap: Snapshot) => {
          if (opened) return
          const file = snap.files.find((f) => f.path === visit.file && f.text) ?? snap.files.find((f) => f.path === snap.entry && f.text)
          // The files may arrive before the manuscript does; then the next frame looks again.
          opened = !!(snap.fileId || file)
          if (file && !snap.fileId) studio.open(file.id)
        }
        let frame = 0
        const flush = () => {
          frame = 0
          const snap = studio.snapshot()
          open(snap)
          say({ type: "changed", snap })
        }
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            studio.subscribe((e) => {
              if (e.type === "changed") frame ||= requestAnimationFrame(flush)
              else if (e.type === "pages") say({ type: "pages", count: e.count })
              else if (e.type === "error") say({ type: "error", message: e.message })
            }),
          ),
          (off) =>
            Effect.sync(() => {
              off()
              cancelAnimationFrame(frame)
            }),
        )
        say({ type: "opened", studio, snap: studio.snapshot() })
        yield* Effect.never
      }),
    ),
  )
export const VisitSchema = Schema.declare((input: unknown): input is Visit => Object.is(input, input), { identifier: "Visit" })
