import { describe, expect, it, vi } from "vitest"
import { selectionOf, stepOf } from "../ui/workspace/AgentPanel"
import { panelCommands } from "../ui/screens/Agents"
import { emptyChat, hear, type Chat, type Entry, type PiFrame } from "./pi"

vi.mock("../loro", () => import("loro-crdt/nodejs"))

const said = (id: string, text: string, state: Entry["state"] = "done"): Entry => ({ id, role: "assistant", text, state })
const after = (...frames: PiFrame[]): Chat => frames.reduce(hear, emptyChat)

describe("the agent panel", () => {
  it("tells no Pi, one that just left and one with the wrong key apart", () => {
    const here: PiFrame = { type: "pi", name: "Pi", allowed: true }
    const gone: PiFrame = { type: "pi", name: null, allowed: false }
    expect(after(gone).pi).toBe("none")
    expect(after(here).pi).toBe("ready")
    expect(after({ ...here, allowed: false }).pi).toBe("closed")
    const away = after(here, { type: "busy", busy: true }, gone)
    expect([away.pi, away.busy]).toEqual(["away", false])
  })
  it("adds text to its entry, replaces an entry by its new version, and starts over from a state", () => {
    const chat = after({ type: "message", message: said("1", "Two", "running") }, { type: "delta", id: "1", text: " tides" }, { type: "delta", id: "9", text: "lost" })
    expect(chat.entries).toEqual([said("1", "Two tides", "running")])
    expect(hear(chat, { type: "message", message: said("1", "Two tides.") }).entries).toEqual([said("1", "Two tides.")])
    expect(hear(chat, { type: "state", busy: true, model: "m", messages: [] })).toMatchObject({ entries: [], busy: true, model: "m" })
  })
  it("sends the selected source with its line, and nothing for a bare cursor", () => {
    const studio = { read: () => "= Tide\n\nBarnacles close." }
    const snap = { files: [{ id: "f", path: "main.typ" }] } as unknown as Parameters<typeof selectionOf>[1]
    const cursor = (from: number, to: number) => ({ range: { fileId: "f", from, to }, line: 9, column: 1 }) as unknown as Parameters<typeof selectionOf>[2]
    expect(selectionOf(studio, snap, cursor(8, 17))).toMatchObject({ path: "main.typ", line: 3, text: "Barnacles" })
    expect(selectionOf(studio, snap, cursor(8, 8))).toBeUndefined()
    expect(selectionOf(studio, snap, null)).toBeUndefined()
  })
  it("says in words what a tool does", () => {
    expect(stepOf({ text: "read_file parts/a b.typ" })).toBe("Reads parts/a b.typ")
    expect(stepOf({ text: "bash" })).toBe("bash")
  })
  it("starts Pi without its own tools", () => {
    const text = panelCommands({ url: "https://n.example/mcp", token: "nisaba_x" })
    expect(text).toContain("curl -fsSO https://n.example/nisaba-pi.js\n")
    expect(text).toMatch(/pi .*-nbt .*--no-mcp .*--nisaba https:\/\/n\.example$/)
  })
})
