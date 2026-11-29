import { describe, expect, it } from "vitest"
import { keyLabel, matches } from "./commands"

const key = (init: Partial<KeyboardEvent>): KeyboardEvent =>
  ({ key: "", code: "", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...init }) as KeyboardEvent

describe("command keys", () => {
  it("takes Mod as Ctrl, and as Cmd on a Mac", () => {
    expect(matches(key({ key: "k", ctrlKey: true }), "Mod+K", false)).toBe(true)
    expect(matches(key({ key: "k", metaKey: true }), "Mod+K", false)).toBe(false)
    expect(matches(key({ key: "k", metaKey: true }), "Mod+K", true)).toBe(true)
    expect(matches(key({ key: "k", ctrlKey: true }), "Mod+K", true)).toBe(false)
  })

  it("needs exactly the named modifiers", () => {
    expect(matches(key({ key: "F", ctrlKey: true, shiftKey: true }), "Mod+Shift+F", false)).toBe(true)
    expect(matches(key({ key: "f", ctrlKey: true }), "Mod+Shift+F", false)).toBe(false)
    expect(matches(key({ key: "F", ctrlKey: true, shiftKey: true, altKey: true }), "Mod+Shift+F", false)).toBe(false)
    expect(matches(key({ key: "k" }), "Mod+K", false)).toBe(false)
  })

  it("reads the physical key when Alt changes the character", () => {
    expect(matches(key({ key: "˜", code: "KeyN", altKey: true }), "Alt+N", true)).toBe(true)
    expect(matches(key({ key: "F8" }), "F8", false)).toBe(true)
    expect(matches(key({ key: "F8", shiftKey: true }), "F8", false)).toBe(false)
    expect(matches(key({ key: "F8", shiftKey: true }), "Shift+F8", false)).toBe(true)
  })

  it("writes keys the way each system does", () => {
    expect(keyLabel("Mod+Shift+F", false)).toBe("Ctrl+Shift+F")
    expect(keyLabel("Mod+Shift+F", true)).toBe("⇧⌘F")
    expect(keyLabel("F1", true)).toBe("F1")
  })
})
