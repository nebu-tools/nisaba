import AxeBuilder from "@axe-core/playwright"
import { expect, saveState, test } from "./harness"

const FILES = [
  {
    path: "main.typ",
    text: '= Coastal Guide\n\nMorning light crosses the quiet bay.\n\n#pagebreak()\n\n#include "chapters/tide.typ"\n',
  },
  {
    path: "chapters/tide.typ",
    text: "== Spring Tide\n\nKelp fronds drift along the granite shelf.\n",
  },
]

test.describe("preview text layer and source/preview jumps", () => {
  test("renders selectable text layer, clicks to source across files, jumps to preview, and passes axe", async ({ world }) => {
    const admin = await world.admin()
    const project = await world.project(admin, "Coastal Guide", FILES)
    const page = await world.open(admin, project)

    await expect(saveState(page)).toHaveText("Saved")
    await expect(page.locator(".page canvas").first()).toBeVisible({ timeout: 60_000 })
    await expect(page.locator(".page")).toHaveCount(2, { timeout: 60_000 })

    // Verify `.page-text` overlay exists on page 1 and contains the typeset text.
    const page1Text = page.locator('.page[data-index="0"] .page-text')
    await expect(page1Text).toBeVisible()
    await expect(page1Text).toContainText("Coastal Guide")
    await expect(page1Text).toContainText("Morning light")

    // Scroll to page 2 so its bitmap and text layer render.
    const page2 = page.locator('.page[data-index="1"]')
    await page2.scrollIntoViewIfNeeded()
    const page2Text = page2.locator(".page-text")
    await expect(page2Text).toContainText("Spring Tide", { timeout: 30_000 })
    await expect(page2Text).toContainText("Kelp fronds")

    // Run WCAG 2.1 AA axe check on the workspace including the preview pane & text layer.
    const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()
    const violations = axe.violations.map((v) => `${v.id}: ${v.help} — ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)
    expect(violations).toEqual([])

    // Drag-selecting text in `.page-text` on page 2 selects the text without jumping away from `main.typ`.
    await expect(page.locator(".open-path")).toHaveText("main.typ")
    const kelpSpan = page2Text.locator("span", { hasText: "Kelp" }).first()
    const box = await kelpSpan.boundingBox()
    expect(box).not.toBeNull()
    await page.mouse.move(box!.x + 2, box!.y + box!.height / 2)
    await page.mouse.down()
    await page.mouse.move(box!.x + box!.width - 2, box!.y + box!.height / 2, { steps: 6 })
    await page.mouse.up()

    const selected = await page.evaluate(() => window.getSelection()?.toString() ?? "")
    expect(selected.trim().length).toBeGreaterThan(0)
    expect(selected).toContain("Kelp")
    // Must not have jumped to `chapters/tide.typ` on a non-collapsed drag selection.
    await expect(page.locator(".open-path")).toHaveText("main.typ")

    // Clear selection, then click directly on text from `chapters/tide.typ` to jump to source.
    await page.evaluate(() => window.getSelection()?.removeAllRanges())
    await page.mouse.click(box!.x + box!.width * 0.4, box!.y + box!.height * 0.5)

    await expect(page.locator(".open-path")).toHaveText("chapters/tide.typ")
    await expect(page.locator(".cm-content")).toContainText("Kelp fronds drift")
    await expect(page.locator(".cm-content")).toBeFocused()
    // Cursor should land on line 3 where "Kelp fronds" lives.
    await expect(page.locator(".statusbar .position")).toContainText("Line 3,")

    // Scroll preview back to top (page 1), then invoke "Jump to preview" via command palette.
    await page.locator(".preview-scroll").evaluate((el) => {
      el.scrollTop = 0
    })
    const scrollBefore = await page.locator(".preview-scroll").evaluate((el) => el.scrollTop)
    expect(scrollBefore).toBe(0)

    await page.keyboard.press("ControlOrMeta+K")
    const paletteInput = page.getByRole("combobox", { name: "Search commands, files and headings" })
    await expect(paletteInput).toBeVisible()
    await paletteInput.fill("Jump to preview")
    await page.keyboard.press("Enter")

    // Preview should scroll down to page 2, render `.preview-jump-marker`, and receive keyboard focus.
    await expect(page2.locator(".preview-jump-marker")).toBeVisible({ timeout: 10_000 })
    await expect(page.locator(".preview-scroll")).toBeFocused()
    await expect.poll(() => page.locator(".preview-scroll").evaluate((el) => el.scrollTop)).toBeGreaterThan(100)
  })
})
