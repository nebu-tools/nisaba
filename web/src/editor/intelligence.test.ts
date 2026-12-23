import { CompletionContext, type CompletionResult } from "@codemirror/autocomplete"
import { EditorState } from "@codemirror/state"
import { describe, expect, it, vi } from "vitest"
import type { Completion } from "../compiler/protocol"
import { completionSource, type Intelligence } from "./intelligence"

vi.mock("../loro", () => import("loro-crdt/nodejs"))

describe("completion", () => {
  const items = ["atlas2024", "duane1987hybrid", "neal2011"].map((label) => ({ kind: "label", label, apply: null, detail: null }))
  const ask = async (raw: string, answer: Partial<Completion> = {}) => {
    const query = vi.fn(async () => ({ replace_from: raw.lastIndexOf("@") + 1, replace_to: raw.length, items, ...answer }))
    const state = EditorState.create({ doc: raw.replaceAll("\r\n", "\n") })
    const result = (await completionSource({ query } as unknown as Intelligence, "main.typ", () => raw)(new CompletionContext(state, state.doc.length, false))) as CompletionResult
    return { result, state, query }
  }
  const continues = (result: CompletionResult, text: string) => (result.validFor as RegExp).test(text)

  it("lets the editor narrow the answer to what is typed after @", async () => {
    const { result, state } = await ask("See @duane")
    expect(result.filter).not.toBe(false)
    // The typed part is compared with the labels, so it must not have the @ in it.
    expect(state.sliceDoc(result.from, result.to)).toBe("duane")
    expect(result.options.map((o) => o.label)).toContain("duane1987hybrid")
  })
  it("goes on with the same answer while a word is typed, and asks again after it", async () => {
    const { result } = await ask("See @")
    expect(["", "d", "duane1987", "jet-sheaf", "größe"].every((t) => continues(result, t))).toBe(true)
    expect(["duane ", "math.", "fig:", "a]"].some((t) => continues(result, t))).toBe(false)
  })
  it("counts line ends as the editor does", async () => {
    const { result, state, query } = await ask("one\r\ntwo\r\n@ne")
    expect(state.sliceDoc(result.from, result.to)).toBe("ne")
    expect(query).toHaveBeenCalledWith(expect.objectContaining({ offset: 13 }), expect.anything())
  })
})
