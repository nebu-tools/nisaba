import { describe, expect, it } from "vitest"
import { enqueueWorkerMessage, untilMidnight } from "./apply"
import type { ToWorker } from "./protocol"

describe("the midnight recompile", () => {
  it("waits until just after the next local midnight", () => {
    const evening = new Date(2026, 10, 18, 23, 59, 0)
    expect(untilMidnight(evening)).toBe(61_000)
    const morning = new Date(2026, 10, 18, 0, 0, 30)
    expect(untilMidnight(morning)).toBe(24 * 3600_000 - 29_000)
  })
})

describe("worker queue render deduplication", () => {
  it("keeps only the latest queued render scale per page index without crossing compile barriers", () => {
    const queue: ToWorker[] = []
    enqueueWorkerMessage(queue, { type: "render", index: 0, scale: 1.2 })
    enqueueWorkerMessage(queue, { type: "render", index: 1, scale: 1.2 })
    enqueueWorkerMessage(queue, { type: "render", index: 0, scale: 2.0 })
    enqueueWorkerMessage(queue, { type: "compile", id: 1, visible: [0], scale: 2.0 })
    enqueueWorkerMessage(queue, { type: "render", index: 0, scale: 2.5 })
    enqueueWorkerMessage(queue, { type: "render", index: 0, scale: 3.0 })
    expect(queue).toEqual([
      { type: "render", index: 0, scale: 2.0 },
      { type: "render", index: 1, scale: 1.2 },
      { type: "compile", id: 1, visible: [0], scale: 2.0 },
      { type: "render", index: 0, scale: 3.0 },
    ])
  })
})
