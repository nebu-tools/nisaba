import { expect, it, vi } from "vitest"
import { looks } from "../shared/appearance"
import { commandEntries } from "./CommandPalette"
import { availableCommands, noteKeys } from "./commands"

vi.mock("../../loro", () => import("loro-crdt/nodejs"))

it("shows commenters their own suggestion actions and hides editing shortcuts", () => {
  const access = { editable: false, commentable: true, owner: false }
  const commands = availableCommands(access).map((c) => c.id)
  expect(commands).toContain("comment")
  expect(commands).not.toContain("format")
  expect(commands).not.toContain("undo-decision")
  expect(noteKeys(access)).toContainEqual(["X", "Withdraw"])
  expect(noteKeys(access)).not.toContainEqual(["A", "Accept"])
})

it("keeps viewer note shortcuts read-only", () => {
  const access = { editable: false, commentable: false, owner: false }
  expect(availableCommands(access).some((c) => c.needs)).toBe(false)
  expect(noteKeys(access).map(([key]) => key)).toEqual(["J", "K", "Enter", "S"])
})

it("lets everyone choose how Nisaba looks from the palette, also a guest who only reads", () => {
  const found = commandEntries({ editable: false, commentable: false, owner: false, guest: true }).map((e) => e.value)
  for (const id of ["appearance", ...Object.keys(looks)]) expect(found).toContain("command:" + id)
})
