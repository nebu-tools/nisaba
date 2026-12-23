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
  p.widths.write.source = 540
  p.outlineHeight = 310
  p.previewMode = "text"
  p.editorWrap = false
  expect(savePrefs(p, storage)).toBe(true)
  expect(loadPrefs(storage)).toEqual(p)
  expect(defaults.widths.review.notes).toBe(320)
  expect(defaults.widths.write.source).toBeNull()
  expect(defaults.outlineHeight).toBe(240)
})
it("treats null or 0 source width as untouched and validates outlineHeight", () => {
  expect(loadPrefs({ getItem: () => JSON.stringify({ widths: { write: { source: 0 } }, outlineHeight: 150 }) })).toMatchObject({
    widths: { write: { source: null } },
    outlineHeight: 150,
  })
  expect(loadPrefs({ getItem: () => JSON.stringify({ outlineHeight: 10 }) }).outlineHeight).toBe(defaults.outlineHeight)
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
