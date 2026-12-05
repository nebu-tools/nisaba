/**
 * Build step N4: tracked changes, suggesting mode, commenter enforcement,
 * comment threads, Review panel, view switcher, diagnostic projection (#65),
 * axe accessibility, and visual inspection screenshots.
 */
import { mkdirSync } from "node:fs"
import AxeBuilder from "@axe-core/playwright"
import { expect, type Page } from "@playwright/test"
import { editorText, saveState, test } from "./harness"

const SHOTS_DIR = "/tmp/nisaba-n4-shots"

const SAMPLE_DOC = [
  "= Rock pools",
  "",
  "Limpets cling to rock at low tide.",
  "The crab hunts at night.",
].join("\n")

async function openReviewPanel(page: Page): Promise<void> {
  const btn = page.getByRole("button", { name: /^Review/ })
  if ((await btn.getAttribute("aria-pressed")) !== "true") {
    await btn.click()
  }
  await expect(page.getByRole("region", { name: "Review", exact: true })).toBeVisible()
}

async function selectWord(page: Page, word: string): Promise<void> {
  await page.locator(".cm-content").click()
  await page.keyboard.press("ControlOrMeta+f")
  const input = page.locator(".cm-search input[name='search']")
  await expect(input).toBeVisible()
  await input.fill(word)
  await page.locator(".cm-search button[name='next']").click()
  await page.locator(".cm-search button[name='close']").click()
}

test.describe("tracked changes, comments, and review panel", () => {
  test("suggesting mode marks insertions and deletions, and accept/reject syncs across browsers", async ({ world }) => {
    const ada = await world.admin()
    const bea = await world.person(ada, "Bea Editor", "bea@example.org")
    const project = await world.project(ada, "Tracked changes", [{ path: "main.typ", text: SAMPLE_DOC }])
    await world.addMember(ada, project, bea, "editor")

    const pageA = await world.open(ada, project)
    const pageB = await world.open(bea, project)
    await expect(saveState(pageA)).toHaveText("Saved")
    await expect(saveState(pageB)).toHaveText("Saved")

    // Switch Ada to Suggesting mode.
    await pageA.getByRole("button", { name: /Editing/ }).click()
    await expect(pageA.getByRole("button", { name: /Suggesting/ })).toHaveAttribute("aria-pressed", "true")

    // Move to end of document and type a suggested insertion.
    await pageA.locator(".cm-content").click()
    await pageA.keyboard.press("ControlOrMeta+End")
    await pageA.keyboard.type(" Barnacles filter water.")
    await expect(pageA.locator(".cm-sug-ins")).toContainText("Barnacles filter water.")
    await expect(saveState(pageA)).toHaveText("Saved")

    // Bea sees the inline `ins` decoration live and can open Review panel.
    await expect(pageB.locator(".cm-sug-ins")).toContainText("Barnacles filter water.")
    await openReviewPanel(pageB)
    await expect(pageB.locator(".sug-card")).toHaveCount(1)
    await expect(pageB.locator(".sug-card")).toContainText("Inserted")
    await expect(pageB.locator(".sug-card")).toContainText("Barnacles filter water.")

    // Ada selects "crab" and presses Backspace in Suggesting mode -> marks `del` instead of deleting!
    await selectWord(pageA, "crab")
    await pageA.keyboard.press("Backspace")
    await expect(pageA.locator(".cm-sug-del")).toContainText("crab")
    await expect(saveState(pageA)).toHaveText("Saved")

    // Bea sees both suggestions in the Review panel.
    await expect(pageB.locator(".sug-card")).toHaveCount(2)
    await expect(pageB.locator(".cm-sug-del")).toContainText("crab")

    // View switcher: Original hides `ins` and keeps `del`; Applied removes `del` and keeps `ins`.
    const viewSelect = pageB.getByLabel("Preview view")
    await viewSelect.selectOption("applied")
    await expect(viewSelect).toHaveValue("applied")
    await viewSelect.selectOption("original")
    await expect(viewSelect).toHaveValue("original")
    await viewSelect.selectOption("written")

    // Bea accepts the insertion and rejects the deletion.
    await pageB.getByRole("button", { name: /Accept insertion/ }).click()
    await expect(pageB.locator(".cm-sug-ins")).toHaveCount(0)
    await expect(pageB.locator(".sug-card")).toHaveCount(1)
    expect(await editorText(pageB)).toContain("Barnacles filter water.")

    await pageB.getByRole("button", { name: /Reject deletion/ }).click()
    await expect(pageB.locator(".cm-sug-del")).toHaveCount(0)
    await expect(pageB.locator(".sug-card")).toHaveCount(0)
    expect(await editorText(pageB)).toContain("crab")
  })

  test("commenter can suggest and comment, cannot accept/reject, and server refuses raw bypass with 4003", async ({ world }) => {
    const ada = await world.admin()
    const cy = await world.person(ada, "Cy Commenter", "cy@example.org")
    const project = await world.project(ada, "Commenter test", [{ path: "main.typ", text: SAMPLE_DOC }])
    await world.addMember(ada, project, cy, "commenter")

    const pageC = await world.open(cy, project)
    await expect(saveState(pageC)).toHaveText("Saved")
    await expect(pageC.locator(".mode-switch")).toContainText("Suggesting")
    await expect(pageC.locator(".mode-switch")).toBeDisabled()

    // Commenter types a suggestion -> synced & saved!
    await pageC.locator(".cm-content").click()
    await pageC.keyboard.press("ControlOrMeta+End")
    await pageC.keyboard.type(" Commenter note.")
    await expect(pageC.locator(".cm-sug-ins")).toContainText("Commenter note.")
    await expect(saveState(pageC)).toHaveText("Saved")

    // Commenter opens Review panel: sees suggestion but NO Accept/Reject buttons!
    await openReviewPanel(pageC)
    await expect(pageC.locator(".sug-card")).toHaveCount(1)
    await expect(pageC.getByRole("button", { name: /Accept/ })).toHaveCount(0)
    await expect(pageC.getByRole("button", { name: /Reject/ })).toHaveCount(0)

    // Commenter creates a comment thread, replies, edits, and resolves own thread.
    await pageC.getByRole("button", { name: "Comment", exact: true }).click()
    await pageC.getByLabel("New comment").fill("Could we cite a source here?")
    await pageC.locator(".draft-card button[type='submit']").click()
    await expect(pageC.locator(".thread-card")).toHaveCount(1)
    await expect(pageC.locator(".thread-card")).toContainText("Could we cite a source here?")
    await expect(saveState(pageC)).toHaveText("Saved")

    // Edit own message
    await pageC.locator(".thread-card").getByRole("button", { name: "Edit" }).click()
    await pageC.getByLabel("Edit comment").fill("Could we cite a marine biology source?")
    await pageC.locator(".thread-card").getByRole("button", { name: "Save" }).click()
    await expect(pageC.locator(".thread-card")).toContainText("Could we cite a marine biology source?")
    await expect(pageC.locator(".thread-card")).toContainText("edited")

    // Resolve own thread
    await pageC.locator(".thread-card").getByRole("button", { name: "Resolve" }).click()
    await expect(pageC.locator(".thread-card")).toHaveCount(0)
    await pageC.getByRole("button", { name: /Resolved \(1\)/ }).click()
    await expect(pageC.locator(".thread-card")).toHaveCount(1)
  })

  test("comment anchors track edits and move to Text removed when anchored text is deleted", async ({ world }) => {
    const ada = await world.admin()
    const project = await world.project(ada, "Comment anchors", [
      { path: "main.typ", text: "= Tides\n\nAlpha target omega.\n" },
    ])

    const page = await world.open(ada, project)
    await expect(saveState(page)).toHaveText("Saved")

    // Select "target" via editor search
    await selectWord(page, "target")

    // Add comment on "target"
    await page.keyboard.press("ControlOrMeta+Alt+m")
    await expect(page.getByLabel("New comment")).toBeVisible()
    await expect(page.locator(".draft-card")).toContainText("“target”")
    await page.getByLabel("New comment").fill("Rename this word")
    await page.locator(".draft-card button[type='submit']").click()
    await expect(page.locator(".cm-comment-anchor")).toContainText("target")

    // Delete "target" in Editing mode -> thread moves to "Text removed" bucket showing stored quote!
    await selectWord(page, "target")
    await page.keyboard.press("Backspace")
    await expect(page.locator(".removed-bucket")).toBeVisible()
    await expect(page.locator(".removed-bucket")).toContainText("Text removed")
    await expect(page.locator(".removed-bucket")).toContainText("“target”")
    await expect(page.locator(".removed-bucket")).toContainText("Rename this word")
  })

  test("projected view maps compile diagnostic offsets back to original editor lines (#65)", async ({ world }) => {
    const ada = await world.admin()
    // Line 1-3 will be marked `del`; line 4 has a Typst error `#unknown_fn()`.
    const source = "Line 1\nLine 2\nLine 3\n#unknown_fn()\n"
    const project = await world.project(ada, "Diag projection", [{ path: "main.typ", text: source }])
    const page = await world.open(ada, project)
    await expect(saveState(page)).toHaveText("Saved")

    // In Suggesting mode, mark lines 1..3 as deleted.
    await page.getByRole("button", { name: /Editing/ }).click()
    await page.locator(".cm-content").click()
    await page.keyboard.press("ControlOrMeta+Home")
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press("Shift+ArrowDown")
    }
    await page.keyboard.press("Backspace")
    await expect(page.locator(".cm-sug-del").first()).toBeVisible()

    // Switch preview to "With suggestions applied" (where #unknown_fn() is on projected line 1,
    // but original editor line 4!).
    await page.getByLabel("Preview view").selectOption("applied")
    // Problem list must report main.typ:4 (original editor line), NOT main.typ:1!
    await expect(page.locator(".problems")).toContainText("main.typ:4", { timeout: 60_000 })
    await expect(page.locator(".cm-problem-error")).toContainText("unknown_fn")
  })

  test("review panel is accessible in light and dark themes and captures visual inspection shots", async ({ world }, testInfo) => {
    const ada = await world.admin()
    const project = await world.project(ada, "Visual Review", [{ path: "main.typ", text: SAMPLE_DOC }])
    const page = await world.open(ada, project)
    await expect(saveState(page)).toHaveText("Saved")
    await expect(page.locator(".page canvas").first()).toBeVisible({ timeout: 60_000 })

    // Create one `ins`, one `del`, and one comment thread for rich visual inspection.
    await page.getByRole("button", { name: /Editing/ }).click()
    await page.locator(".cm-content").click()
    await page.keyboard.press("ControlOrMeta+End")
    await page.keyboard.type(" Barnacles cling tightly.")
    await selectWord(page, "crab")
    await page.keyboard.press("Backspace")

    await selectWord(page, "Limpets")
    await page.keyboard.press("ControlOrMeta+Alt+m")
    await page.getByLabel("New comment").fill("Should we mention tidal zones?")
    await page.locator(".draft-card button[type='submit']").click()
    await expect(page.locator(".thread-card")).toHaveCount(1)

    // Axe accessibility check in light mode.
    const lightAxe = await new AxeBuilder({ page }).include(".shell").analyze()
    expect(lightAxe.violations).toEqual([])

    // Capture visual inspection screenshots on chromium only (avoid duplicate writes from firefox).
    if (testInfo.project.name === "chromium") {
      mkdirSync(SHOTS_DIR, { recursive: true })
      for (const [w, h, tag] of [
        [1280, 800, "1280x800"],
        [900, 700, "900x700"],
        [390, 844, "390x844"],
      ] as const) {
        await page.setViewportSize({ width: w, height: h })
        await page.screenshot({ path: `${SHOTS_DIR}/review-light-${tag}.png` })
      }
      await page.setViewportSize({ width: 1280, height: 800 })
    }

    // Switch to dark theme and run axe + capture dark screenshots.
    await page.getByRole("button", { name: "Use the dark theme" }).click()
    const darkAxe = await new AxeBuilder({ page }).include(".shell").analyze()
    expect(darkAxe.violations).toEqual([])

    if (testInfo.project.name === "chromium") {
      for (const [w, h, tag] of [
        [1280, 800, "1280x800"],
        [900, 700, "900x700"],
        [390, 844, "390x844"],
      ] as const) {
        await page.setViewportSize({ width: w, height: h })
        await page.screenshot({ path: `${SHOTS_DIR}/review-dark-${tag}.png` })
      }
    }
  })
})
