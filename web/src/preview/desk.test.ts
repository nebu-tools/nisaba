import { describe, it, expect } from "vitest"
import { placeNotes } from "./desk"
describe("margin placement", () => {
  const notes = [
    { anchor: 90, height: 33 },
    { anchor: 110, height: 60 },
    { anchor: 122, height: 20 },
  ]
  it("places resting notes below the preceding card", () => expect(placeNotes(notes)).toEqual([90, 131, 199]))
  it("pins the active note and sweeps in both directions", () => expect(placeNotes(notes, 1)).toEqual([69, 110, 178]))
  it("restarts from zero when the first note goes above the scene", () =>
    expect(placeNotes([{ anchor: 0, height: 120 }, ...notes], 2)).toEqual([0, 128, 169, 237]))
  it("handles no cards", () => expect(placeNotes([])).toEqual([]))
})
