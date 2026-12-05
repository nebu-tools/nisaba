/**
 * Build step N5: references through pinakes — panel, RIS/BibTeX import,
 * duplicate preview before adding, editing (preserving unknown fields),
 * `@` completion from library + `.bib` file, preview rendering, PDF export,
 * role enforcement, and light/dark axe accessibility.
 */
import AxeBuilder from "@axe-core/playwright"
import { expect, type Page } from "@playwright/test"
import { editorText, saveState, test } from "./harness"

const SAMPLE_RIS = [
  "TY  - JOUR",
  "TI  - Moths of the forest edge",
  "AU  - Adeyemi, Ada",
  "PY  - 2019",
  "JO  - Journal of Ecology",
  "VL  - 42",
  "IS  - 3",
  "SP  - 101",
  "EP  - 118",
  "DO  - 10.5555/moths.2019",
  "ER  - ",
].join("\n")

const SAMPLE_BIBTEX_WITH_DUP = [
  "@article{adeyemi_dup,",
  "  author = {Adeyemi, Ada},",
  "  title = {Moths of the forest edge},",
  "  journal = {Journal of Ecology},",
  "  year = {2019},",
  "  doi = {10.5555/moths.2019},",
  "}",
  "",
  "@book{lind2021tides,",
  "  author = {Lind, Bo},",
  "  title = {Coastal tide tables},",
  "  publisher = {North Sea Press},",
  "  year = {2021},",
  "}",
].join("\n")

const EXTRA_BIB = [
  "@article{shore1960,",
  "  author = {Shore, Robin},",
  "  title = {Intertidal zones},",
  "  year = {1960},",
  "}",
].join("\n")

async function openReferencesPanel(page: Page): Promise<void> {
  const btn = page.getByRole("button", { name: "References", exact: true })
  if ((await btn.getAttribute("aria-pressed")) !== "true") {
    await btn.click()
  }
  await expect(page.getByRole("region", { name: "References", exact: true })).toBeVisible()
}

async function checkAxe(page: Page, what: string): Promise<void> {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme })
    const results = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"])
      .analyze()
    const found = results.violations.map(
      (v) => `${v.id}: ${v.help} — ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`,
    )
    expect(found, `${what}, ${colorScheme}`).toEqual([])
  }
}

test.describe("references through pinakes", () => {
  test.setTimeout(180_000)

  test("import RIS, duplicate preview on BibTeX, edit entry, @ completion, preview, PDF export, and a11y", async ({ world }) => {
    const ada = await world.admin()
    const cy = await world.person(ada, "Cy Commenter", "cy@example.org")
    const project = await world.project(ada, "Coastal study", [
      {
        path: "main.typ",
        text: "= Coastal study\n\nSee \n",
      },
      { path: "extra.bib", text: EXTRA_BIB },
    ])
    await world.addMember(ada, project, cy, "commenter")

    const page = await world.open(ada, project)
    await expect(saveState(page)).toHaveText("Saved")
    // Wait for WASM preview worker to finish initial compile before importing.
    await expect(page.locator(".page canvas").first()).toBeVisible({ timeout: 60_000 })

    // 1. Open References panel and import RIS.
    await openReferencesPanel(page)
    await page.getByRole("button", { name: "Import", exact: true }).click()
    const dialog = page.getByRole("dialog", { name: "Import references" })
    await expect(dialog).toBeVisible()
    await dialog.getByLabel("Or paste references").fill(SAMPLE_RIS)
    await dialog.getByRole("button", { name: "Preview import" }).click()
    await expect(dialog.getByText("Detected format: ris.")).toBeVisible()
    await expect(dialog.getByText("@adeyemi2019moths")).toBeVisible()
    await checkAxe(page, "import preview dialog")
    await dialog.getByRole("button", { name: "Add 1 reference" }).click()
    await expect(dialog).toBeHidden()
    await expect(page.locator(".ref-card")).toHaveCount(1)
    await expect(page.locator(".ref-card")).toContainText("@adeyemi2019moths")
    await expect(saveState(page)).toHaveText("Saved")

    // 2. Import BibTeX containing a duplicate of adeyemi2019moths + a new entry lind2021tides.
    await page.getByRole("button", { name: "Import", exact: true }).click()
    await expect(dialog).toBeVisible()
    await dialog.getByLabel("Or paste references").fill(SAMPLE_BIBTEX_WITH_DUP)
    await dialog.getByRole("button", { name: "Preview import" }).click()
    await expect(dialog.getByText(/1 potential duplicate found/)).toBeVisible()
    await expect(dialog.getByText(/Exact duplicate/)).toBeVisible()
    // Default decision skips the duplicate and adds only the new book.
    await expect(dialog.getByRole("button", { name: "Add 1 reference" })).toBeVisible()
    await dialog.getByRole("button", { name: "Add 1 reference" }).click()
    await expect(dialog).toBeHidden()
    await expect(page.locator(".ref-card")).toHaveCount(2)
    await expect(saveState(page)).toHaveText("Saved")

    // 3. Edit an entry.
    await page.getByRole("button", { name: "Edit lind2021tides" }).click()
    const editDialog = page.getByRole("dialog", { name: "Edit @lind2021tides" })
    await expect(editDialog).toBeVisible()
    await editDialog.getByLabel("Title").fill("Coastal tide tables (2nd ed.)")
    await checkAxe(page, "edit reference dialog")
    await editDialog.getByRole("button", { name: "Save reference" }).click()
    await expect(editDialog).toBeHidden()
    await expect(page.locator(".ref-card").filter({ hasText: "@lind2021tides" })).toContainText(
      "Coastal tide tables (2nd ed.)",
    )
    await expect(saveState(page)).toHaveText("Saved")

    // 4. Filter references and check axe on References panel in light & dark themes.
    await page.getByLabel("Filter references").fill("moths")
    await expect(page.locator(".ref-card")).toHaveCount(1)
    await page.getByLabel("Filter references").fill("")
    await expect(page.locator(".ref-card")).toHaveCount(2)
    await checkAxe(page, "references panel")

    // 5. Test `@` completion from BOTH library (`@adeyemi2019moths`) and `.bib` (`@shore1960`).
    await page.locator(".cm-content").click()
    // Move to line 3 ("See ") and complete @adeyemi2019moths and @shore1960.
    await page.keyboard.press("ControlOrMeta+Home")
    await page.keyboard.press("ArrowDown")
    await page.keyboard.press("ArrowDown")
    await page.keyboard.press("End")
    await page.keyboard.type("@adey")
    const popup = page.locator(".cm-tooltip-autocomplete")
    await expect(popup).toBeVisible()
    await expect(popup.locator('li[aria-selected="true"]')).toContainText("@adeyemi2019moths")
    // CodeMirror's autocompletion has a 75 ms interactionDelay before Enter accepts.
    await page.waitForTimeout(120)
    await page.keyboard.press("Enter")
    await page.keyboard.type(" and @shor")
    await expect(popup).toBeVisible()
    await expect(popup.locator('li[aria-selected="true"]')).toContainText("@shore1960")
    await page.waitForTimeout(120)
    await page.keyboard.press("Enter")
    await page.keyboard.type('.\n\n#bibliography(("references.yml", "extra.bib"))\n')

    const text = await editorText(page)
    expect(text).toContain("@adeyemi2019moths")
    expect(text).toContain("@shore1960")
    await expect(saveState(page)).toHaveText("Saved")

    // 6. Verify preview compiles cleanly (no errors) and server PDF export succeeds.
    await expect(page.getByText("No problems")).toBeVisible({ timeout: 30_000 })
    const pdfRes = await ada.context.request.get(`${world.base}/api/projects/${project.id}/export.pdf`)
    expect(pdfRes.status()).toBe(200)
    const pdfBytes = await pdfRes.body()
    expect(pdfBytes.subarray(0, 5).toString()).toBe("%PDF-")

    // 7. Verify commenter can view/search references but cannot import/edit/delete.
    const commenterPage = await world.open(cy, project)
    await openReferencesPanel(commenterPage)
    await expect(commenterPage.locator(".ref-card")).toHaveCount(2)
    await expect(commenterPage.getByRole("button", { name: "Import", exact: true })).toHaveCount(0)
    await expect(commenterPage.getByRole("button", { name: /^Edit / })).toHaveCount(0)
    await expect(commenterPage.getByRole("button", { name: /^Delete / })).toHaveCount(0)
  })
})
