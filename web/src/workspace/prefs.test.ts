import { it, expect } from "vitest"
import { defaults, loadPrefs, savePrefs } from "./prefs"
it("keeps per-preset widths and independent presentation choices", () => {
  let value = ""
  const storage = {
    getItem: () => value,
    setItem: (_: string, v: string) => {
      value = v
    },
  }
  const p = structuredClone(defaults)
  p.widths.review.notes = 374
  p.previewMode = "text"
  p.editorWrap = false
  expect(savePrefs(p, storage)).toBe(true)
  expect(loadPrefs(storage)).toEqual(p)
  expect(defaults.widths.review.notes).toBe(320)
})
it("recovers from invalid or denied storage", () => {
  expect(loadPrefs({ getItem: () => "{bad" })).toEqual(defaults)
  expect(loadPrefs({ getItem: () => JSON.stringify({ editorFontSize: -1, theme: "sepia", editorWrap: "off" }) })).toEqual(defaults)
  expect(
    savePrefs(defaults, {
      setItem() {
        throw Error()
      },
    }),
  ).toBe(false)
})
