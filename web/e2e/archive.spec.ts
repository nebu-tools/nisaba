/**
 * Build step N9: project archive export/import (.zip), replace-import with
 * pre-import checkpoint, close code 4409 (live and offline dirty client),
 * and axe accessibility checks.
 */
import { readFileSync } from "node:fs"
import AxeBuilder from "@axe-core/playwright"
import { expect, type Page } from "@playwright/test"
import { banner, editorText, saveState, test } from "./harness"

async function openProjectMenu(page: Page, projectName: string): Promise<void> {
  await page.getByRole("button", { name: `Project ${projectName}` }).click()
}

test.describe("project archive and close code 4409", () => {
  test("export archive, import as new project, replace existing project with 4409, and inspect pre-import checkpoint", async ({ world }) => {
    const owner = await world.admin()
    const collab = await world.person(owner, "Collab", "collab@example.org")

    const original = await world.project(owner, "Coastal Field Guide", [
      { path: "main.typ", text: "= Coastal Field Guide\n\nBarnacles cling to granite.\n" },
      { path: "notes.typ", text: "Low tide notes.\n" },
    ])
    await world.addMember(owner, original, collab, "editor")

    // Open project as owner and add a comment so we verify comments round-trip too.
    const ownerPage = await world.open(owner, original)
    await expect(saveState(ownerPage)).toHaveText("Saved")

    // Add a comment thread via Review panel.
    await ownerPage.getByRole("button", { name: /^Review/ }).click()
    await ownerPage.getByRole("button", { name: "Comment", exact: true }).click()
    await ownerPage.getByLabel("New comment").fill("Verify species name.")
    await ownerPage.locator(".draft-card button[type='submit']").click()
    await expect(ownerPage.locator(".thread-card")).toContainText("Verify species name.")
    await expect(saveState(ownerPage)).toHaveText("Saved")

    // 1. Export archive (.zip) via Project menu.
    await openProjectMenu(ownerPage, "Coastal Field Guide")
    const downloadPromise = ownerPage.waitForEvent("download")
    await ownerPage.getByRole("menuitem", { name: "Download archive (.zip)", exact: true }).click()
    const archiveDownload = await downloadPromise
    const archivePath = await archiveDownload.path()
    expect(archivePath).toBeTruthy()
    const zipHeader = readFileSync(archivePath!).subarray(0, 2).toString("ascii")
    expect(zipHeader).toBe("PK")
    await expect(ownerPage.locator(".statusbar")).toContainText("Archive downloaded.")

    // 2. Navigate to Projects screen and import the archive as a new project.
    await ownerPage.getByRole("link", { name: "Back to projects" }).click()
    await expect(ownerPage.getByRole("heading", { name: "Projects" })).toBeVisible()

    const axeProjects = await new AxeBuilder({ page: ownerPage }).analyze()
    expect(axeProjects.violations).toEqual([])

    const chooserPromise = ownerPage.waitForEvent("filechooser")
    await ownerPage.getByRole("button", { name: "Import archive", exact: true }).click()
    const chooser = await chooserPromise
    await chooser.setFiles(archivePath!)

    // Navigates into the newly imported project and preserves files + comments.
    await expect(ownerPage).toHaveURL(/\/p\/[a-f0-9]+/)
    expect(ownerPage.url()).not.toContain(original.id)
    await expect(saveState(ownerPage)).toHaveText("Saved")
    expect(await editorText(ownerPage)).toContain("Barnacles cling to granite.")
    await ownerPage.getByRole("button", { name: /^Review/ }).click()
    await expect(ownerPage.locator(".thread-card")).toContainText("Verify species name.")

    // 3. Create a replacement archive from a second project.
    const replacement = await world.project(owner, "Replacement Edition", [
      { path: "main.typ", text: "= Replacement Edition\n\nFresh content from archive.\n" },
    ])
    const replPage = await world.open(owner, replacement)
    await expect(saveState(replPage)).toHaveText("Saved")
    await openProjectMenu(replPage, "Replacement Edition")
    const replDlPromise = replPage.waitForEvent("download")
    await replPage.getByRole("menuitem", { name: "Download archive (.zip)", exact: true }).click()
    const replArchivePath = (await (await replDlPromise).path())!
    await replPage.close()

    // 4. Open original project in both owner's tab and collaborator's tab.
    await ownerPage.goto(`${world.server.base}/p/${original.id}`)
    await expect(saveState(ownerPage)).toHaveText("Saved")
    const collabPage = await world.open(collab, original)
    await expect(saveState(collabPage)).toHaveText("Saved")

    // Owner opens "Import archive…" dialog and runs axe accessibility check.
    await openProjectMenu(ownerPage, "Coastal Field Guide")
    await ownerPage.getByRole("menuitem", { name: "Import archive…", exact: true }).click()
    const dialog = ownerPage.locator("dialog[open]")
    await expect(dialog).toBeVisible()
    const axeDialog = await new AxeBuilder({ page: ownerPage }).include("dialog[open]").analyze()
    expect(axeDialog.violations).toEqual([])

    await dialog.getByLabel("Archive file (.zip)").setInputFiles(replArchivePath)
    await dialog.getByRole("button", { name: "Replace project", exact: true }).click()

    // Owner tab reloads and shows the replaced document.
    await expect(ownerPage.locator(".cm-content")).toContainText("Fresh content from archive.", { timeout: 15_000 })
    await expect(saveState(ownerPage)).toHaveText("Saved")
    expect(await editorText(ownerPage)).toContain("Fresh content from archive.")

    // 5. Collaborator's live tab receives 4409 ("Project replaced") banner!
    await expect(saveState(collabPage)).toHaveText("Project replaced")
    await expect(banner(collabPage)).toContainText("replaced by an archive import")
    await expect(banner(collabPage).getByRole("button", { name: "Reload project" })).toBeVisible()

    // Clicking "Reload project" clears local cache and loads the replaced document.
    await banner(collabPage).getByRole("button", { name: "Reload project" }).click()
    await expect(collabPage.locator(".cm-content")).toContainText("Fresh content from archive.", { timeout: 15_000 })
    await expect(saveState(collabPage)).toHaveText("Saved")
    expect(await editorText(collabPage)).toContain("Fresh content from archive.")

    // 6. Pre-import checkpoint appears in History and is inspectable.
    await ownerPage.getByRole("button", { name: "History", exact: true }).click()
    await expect(ownerPage.locator(".history-item", { hasText: "Before archive import" })).toBeVisible()
    await ownerPage.locator(".history-item", { hasText: "Before archive import" }).click()
    await expect(ownerPage.locator(".history-files")).toContainText("main.typ")
    await ownerPage.getByRole("button", { name: "At checkpoint", exact: true }).click()
    await expect(ownerPage.locator(".history-full-text")).toContainText("Barnacles cling to granite.")
  })

  test("offline collaborator with unsent edits gets 4409 with unsent-changes download on reconnect", async ({ world }) => {
    const owner = await world.admin()
    const collab = await world.person(owner, "Offline Collab", "offline-collab@example.org")

    const project = await world.project(owner, "Tide Log", [
      { path: "main.typ", text: "= Tide Log\n\nInitial line.\n" },
    ])
    await world.addMember(owner, project, collab, "editor")

    // Prepare replacement archive via API.
    const repl = await world.project(owner, "New Tide Log", [
      { path: "main.typ", text: "= New Tide Log\n\nReplaced document.\n" },
    ])
    const zipResp = await owner.request.get(`${world.server.base}/api/projects/${repl.id}/archive.zip`)
    expect(zipResp.status()).toBe(200)
    const zipBytes = await zipResp.body()

    // Collaborator opens project, waits for Saved (stores epoch in IDB).
    const collabPage = await world.open(collab, project)
    await expect(saveState(collabPage)).toHaveText("Saved")

    // Collaborator goes offline: drop the open loopback socket cleanly by
    // stopping the server while collab is marked offline, then restart the
    // server so the owner can replace the project while collab stays offline.
    await world.server.kill()
    await collab.context.setOffline(true)
    await expect(saveState(collabPage)).toHaveText("Offline. Everything is saved.")
    await collabPage.locator(".cm-content").click()
    await collabPage.keyboard.press("ControlOrMeta+End")
    await collabPage.keyboard.type("\nUnsent offline note.")
    await expect(saveState(collabPage)).toHaveText("Offline. Changes are kept on this device.")

    await world.server.start()

    // Owner replaces the project while collaborator is offline.
    const replaceResp = await owner.request.post(`${world.server.base}/api/projects/${project.id}/import`, {
      headers: { origin: world.server.base, "content-type": "application/octet-stream" },
      data: zipBytes,
    })
    expect(replaceResp.status()).toBe(200)

    // Collaborator comes back online -> reconnects with old ?epoch= -> receives 4409!
    await collab.context.setOffline(false)
    await expect(saveState(collabPage)).toHaveText("Project replaced", { timeout: 15_000 })
    await expect(banner(collabPage)).toContainText("replaced by an archive import")
    await expect(banner(collabPage).getByRole("button", { name: "Download unsent changes" })).toBeVisible()
    await expect(banner(collabPage).getByRole("button", { name: "Clear local cache and reload" })).toBeVisible()

    // Download unsent changes preserves the offline edit.
    const dlPromise = collabPage.waitForEvent("download")
    await banner(collabPage).getByRole("button", { name: "Download unsent changes" }).click()
    const dl = await dlPromise
    const savedText = readFileSync((await dl.path())!, "utf8")
    expect(savedText).toContain("Unsent offline note.")

    // Clear local cache and reload loads the new replaced document cleanly.
    await banner(collabPage).getByRole("button", { name: "Clear local cache and reload" }).click()
    await expect(collabPage.locator(".cm-content")).toContainText("Replaced document.", { timeout: 15_000 })
    await expect(saveState(collabPage)).toHaveText("Saved")
    expect(await editorText(collabPage)).toContain("Replaced document.")
  })
})
