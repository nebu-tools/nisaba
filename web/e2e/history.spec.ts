/**
 * Build step N7: checkpoints, History panel, inline diff, non-destructive
 * restore through the live sync room, and axe accessibility.
 */
import AxeBuilder from "@axe-core/playwright"
import { expect, type Page } from "@playwright/test"
import { editorText, saveState, test } from "./harness"

const INITIAL_DOC = [
  "= Tide pools",
  "",
  "Barnacles cling to granite at low tide.",
  "Limpets graze on algae.",
].join("\n")

async function openHistoryPanel(page: Page): Promise<void> {
  const btn = page.getByRole("button", { name: "History", exact: true })
  if ((await btn.getAttribute("aria-pressed")) !== "true") {
    await btn.click()
  }
  await expect(page.getByRole("region", { name: "History", exact: true })).toBeVisible()
}

test.describe("checkpoints, history panel, and restore", () => {
  test("create checkpoint, edit, inspect diff, restore non-destructively, and pass axe", async ({ world }) => {
    const ada = await world.admin()
    const project = await world.project(ada, "History test", [{ path: "main.typ", text: INITIAL_DOC }])
    const page = await world.open(ada, project)
    await expect(saveState(page)).toHaveText("Saved")

    // Open History panel and save a named manual checkpoint.
    await openHistoryPanel(page)
    await page.getByLabel("Checkpoint name").fill("Initial draft")
    await page.locator(".history-form").getByRole("button", { name: "Save", exact: true }).click()
    await expect(page.locator(".history-item").first()).toContainText("Initial draft")
    await expect(page.locator(".history-item").first()).toContainText("Manual")

    // Edit the document and wait for Saved.
    await page.locator(".cm-content").click()
    await page.keyboard.press("ControlOrMeta+End")
    await page.keyboard.type("\nCrabs hide under stones.")
    await expect(saveState(page)).toHaveText("Saved")
    expect(await editorText(page)).toContain("Crabs hide under stones.")

    // Open the checkpoint in History and inspect its diff.
    await page.locator(".history-item", { hasText: "Initial draft" }).click()
    await expect(page.locator(".history-files")).toContainText("main.typ")
    await expect(page.locator(".history-files")).toContainText("Changed")
    await expect(page.locator(".history-diff .diff-line.add")).toContainText("Crabs hide under stones.")

    // Toggle to "At checkpoint" full file view and verify it shows the original text only.
    await page.getByRole("button", { name: "At checkpoint", exact: true }).click()
    await expect(page.locator(".history-full-text")).toContainText("Barnacles cling to granite")
    await expect(page.locator(".history-full-text")).not.toContainText("Crabs hide under stones.")

    // Switch back to Diff view and run axe accessibility check on the History panel.
    await page.getByRole("button", { name: "Diff", exact: true }).click()
    const axe = await new AxeBuilder({ page }).include(".history-panel").analyze()
    expect(axe.violations).toEqual([])

    // Restore the checkpoint via the confirmation dialog.
    await page.getByRole("button", { name: "Restore this version", exact: true }).click()
    const dialog = page.locator("dialog[open]")
    await expect(dialog).toBeVisible()
    await dialog.getByRole("button", { name: "Restore version", exact: true }).click()
    await expect(dialog).toHaveCount(0)

    // Live editor updates to the restored content!
    await expect.poll(() => editorText(page)).not.toContain("Crabs hide under stones.")
    expect(await editorText(page)).toContain("Limpets graze on algae.")
    await expect(saveState(page)).toHaveText("Saved")

    // Go back to checkpoint list: a "Before restore" safety checkpoint was created!
    await page.getByRole("button", { name: /All checkpoints/ }).click()
    await expect(page.locator(".history-item", { hasText: "Before restore" })).toBeVisible()
  })
})
