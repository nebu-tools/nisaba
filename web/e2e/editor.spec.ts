import { readFileSync } from "node:fs"
import { banner, editorText, expect, saveState, selectedTexts, test, typeAtEnd } from "./harness"

/** A 1×1 PNG. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", "base64")

const FILES = [
  { path: "main.typ", text: '= Rock pools\n\nThe tide turns twice a day.\n\n#include "chapters/crabs.typ"\n' },
  { path: "chapters/crabs.typ", text: "== Crabs\n\nCrabs hide at low tide. The tide pool is home.\n" },
  { path: "refs.bib", text: "@book{shore1960, title={The tide}, author={Hale, A.}, year={1960}}\n" },
]

test.describe("the editor", () => {
  test("typing reaches the server and the preview, and the top bar says when", async ({ world }) => {
    const ada = await world.admin()
    const project = await world.project(ada, "Rock pools", FILES)
    const page = await world.open(ada, project)
    await expect(saveState(page)).toHaveText("Saved")
    await expect(page.locator(".page canvas").first()).toBeVisible({ timeout: 60_000 })
    await typeAtEnd(page, "\nLimpets graze at night.")
    await expect(page.locator(".cm-content")).toContainText("Limpets graze at night.")
    await expect(saveState(page)).toHaveText("Saved")
    // "Saved" means the server holds it.
    expect(await world.serverText(ada, project)).toContain("Limpets graze at night.")
    await expect(page.locator(".statusbar")).toContainText(/\d+ pages?/)
    await expect(page.locator(".statusbar")).toContainText("Owner")
    await expect(page).toHaveTitle("Rock pools · Nisaba")
  })

  test("the file tree creates, renames, moves, deletes and uploads", async ({ world }) => {
    const ada = await world.admin()
    const project = await world.project(ada, "Rock pools", FILES)
    const page = await world.open(ada, project)
    const tree = page.getByRole("tree", { name: "Project files" })
    const item = (name: string) => tree.getByRole("treeitem", { name, exact: true })
    const paths = async (): Promise<string[]> => (await world.api<{ path: string }[]>(ada, "GET", `/api/projects/${project.id}/files`)).map((f) => f.path)
    await expect(item("main.typ")).toHaveAttribute("aria-current", "true")

    // Create: a path the server would refuse is refused at the field; a good one opens the new file.
    await page.getByRole("button", { name: "New file" }).click()
    await page.getByLabel("Path").fill("../outside.typ")
    await page.keyboard.press("Enter")
    await expect(page.getByLabel("Path")).toHaveAttribute("aria-invalid", "true")
    await page.getByLabel("Path").fill("main.typ")
    await page.keyboard.press("Enter")
    await expect(page.getByRole("dialog").getByRole("alert")).toContainText("exists already")
    await page.getByLabel("Path").fill("chapters/tides.typ")
    await page.keyboard.press("Enter")
    await expect(item("tides.typ")).toHaveAttribute("aria-current", "true")
    await expect(page.locator(".open-path")).toHaveText("chapters/tides.typ")
    await page.locator(".cm-content").click()
    await page.keyboard.type("== Tides")
    await expect.poll(paths).toContain("chapters/tides.typ")

    // Rename with F2; the open file keeps its text and its place.
    await item("tides.typ").focus()
    await page.keyboard.press("F2")
    await page.getByLabel("Path").fill("chapters/swell.typ")
    await page.keyboard.press("Enter")
    await expect(item("swell.typ")).toBeVisible()
    await expect(page.locator(".open-path")).toHaveText("chapters/swell.typ")
    await expect(page.locator(".cm-content")).toContainText("== Tides")

    // Move: the same dialog with another folder.
    await item("swell.typ").hover()
    await page.getByRole("button", { name: "Actions for chapters/swell.typ" }).click()
    await page.getByRole("menuitem", { name: "Rename or move" }).click()
    await page.getByLabel("Path").fill("appendix/swell.typ")
    await page.keyboard.press("Enter")
    await expect(item("appendix")).toBeVisible()
    await expect.poll(paths).toEqual(["appendix/swell.typ", "chapters/crabs.typ", "main.typ", "refs.bib"])

    // A folder moves with its files.
    await item("appendix").focus()
    await page.keyboard.press("F2")
    await page.getByLabel("Path").fill("back/matter")
    await page.keyboard.press("Enter")
    await expect.poll(paths).toContain("back/matter/swell.typ")

    // Upload: a text file becomes text, an image becomes an asset.
    await page.locator('input[type="file"]').setInputFiles([
      { name: "notes.typ", mimeType: "text/plain", buffer: Buffer.from("Uploaded notes about ñandú.\n") },
      { name: "limpet.png", mimeType: "image/png", buffer: PNG },
    ])
    await expect(page.getByText("Added 2 files.")).toBeVisible()
    const files = await world.api<{ path: string; text?: string; hash?: string }[]>(ada, "GET", `/api/projects/${project.id}/files`)
    expect(files.find((f) => f.path.endsWith("notes.typ"))?.text).toBe("Uploaded notes about ñandú.\n")
    expect(files.find((f) => f.path.endsWith("limpet.png"))?.hash).toMatch(/^[0-9a-f]{64}$/)
    // An image opens as an image.
    await item("limpet.png").click()
    await expect(page.getByRole("img", { name: /The image .*limpet\.png/ })).toBeVisible()

    // Delete with the Delete key, after a question.
    await item("refs.bib").focus()
    await page.keyboard.press("Delete")
    await expect(page.getByRole("dialog")).toContainText("removed for every member")
    await page.getByRole("button", { name: "Delete", exact: true }).click()
    await expect(item("refs.bib")).toHaveCount(0)
    await expect.poll(paths).not.toContain("refs.bib")
    // Deleting the open file opens another one instead of showing a dead editor.
    await item("main.typ").click()
    await page.keyboard.press("Delete")
    await page.getByRole("button", { name: "Delete", exact: true }).click()
    await expect(page.locator(".open-path")).not.toHaveText("main.typ")
  })

  test("the tree is walked with the arrow keys", async ({ world }) => {
    const ada = await world.admin()
    const project = await world.project(ada, "Rock pools", FILES)
    const page = await world.open(ada, project)
    const tree = page.getByRole("tree", { name: "Project files" })
    await page.keyboard.press("ControlOrMeta+Shift+E")
    await expect(tree.getByRole("treeitem", { name: "main.typ", exact: true })).toBeFocused()
    await page.keyboard.press("Home")
    await expect(tree.getByRole("treeitem", { name: "chapters", exact: true })).toBeFocused()
    await page.keyboard.press("ArrowLeft")
    await expect(tree.getByRole("treeitem", { name: "chapters", exact: true })).toHaveAttribute("aria-expanded", "false")
    await expect(tree.getByRole("treeitem", { name: "crabs.typ", exact: true })).toHaveCount(0)
    await page.keyboard.press("ArrowRight")
    await page.keyboard.press("ArrowRight")
    await expect(tree.getByRole("treeitem", { name: "crabs.typ", exact: true })).toBeFocused()
    await page.keyboard.press("Enter")
    await expect(page.locator(".open-path")).toHaveText("chapters/crabs.typ")
    // Escape goes back to the text.
    await page.keyboard.press("Escape")
    await expect(page.locator(".cm-content")).toBeFocused()
  })

  test("a problem opens the file and the line it comes from, and marks only that file", async ({ world }) => {
    const ada = await world.admin()
    // The error is in an included file, after text that is not ASCII, so byte and UTF-16 offsets differ.
    const chapter = "== Crabs\n\nÑandú 🦀 crabs hide.\n#nosuchfunction()\nMore text.\n"
    const project = await world.project(ada, "Rock pools", [
      { path: "main.typ", text: '= Rock pools\n\nGood text here.\n\n#include "chapters/crabs.typ"\n' },
      { path: "chapters/crabs.typ", text: chapter },
    ])
    const page = await world.open(ada, project)
    const problems = page.getByRole("region", { name: "Problems" })
    const row = problems.getByRole("button", { name: /chapters\/crabs\.typ:4/ })
    await expect(row).toBeVisible({ timeout: 60_000 })
    await expect(row).toContainText("unknown variable: nosuchfunction")
    // main.typ is open and has no problem of its own: nothing is underlined in it.
    await expect(page.locator(".open-path")).toHaveText("main.typ")
    await expect(page.locator(".cm-problem")).toHaveCount(0)
    await expect(page.getByText("Showing the last version that compiled.")).toBeHidden()

    await row.click()
    await expect(page.locator(".open-path")).toHaveText("chapters/crabs.typ")
    await expect(page.locator(".cm-content")).toBeFocused()
    expect(await selectedTexts(page)).toEqual(["nosuchfunction"])
    await expect(page.locator(".cm-problem-error")).toHaveText("nosuchfunction")
    await expect(page.locator(".statusbar")).toContainText("Line 4, column")

    // Fixing it clears the list and the mark.
    await page.keyboard.type("box")
    await expect(problems).toHaveCount(0, { timeout: 30_000 })
    await expect(page.locator(".cm-problem")).toHaveCount(0)
    await expect(page.locator(".statusbar")).toContainText("No problems")

    // F8 walks the problems, also into another file.
    await page.getByRole("treeitem", { name: "main.typ", exact: true }).click()
    await typeAtEnd(page, "\n#alsomissing\n")
    await expect(problems.getByRole("button", { name: /main\.typ:7/ })).toBeVisible({ timeout: 30_000 })
    await page.getByRole("treeitem", { name: "crabs.typ", exact: true }).click()
    await page.keyboard.press("F8")
    await expect(page.locator(".open-path")).toHaveText("main.typ")
    expect(await selectedTexts(page)).toEqual(["alsomissing"])
  })

  test("a viewer reads, and the workspace says so in one line", async ({ world }) => {
    const ada = await world.admin()
    const cy = await world.person(ada, "Cy Viewer", "cy@example.org")
    const project = await world.project(ada, "Rock pools", FILES)
    await world.addMember(ada, project, cy, "viewer")
    const page = await world.open(cy, project)
    await expect(saveState(page)).toHaveText("Read-only")
    await expect(banner(page)).toHaveText("You can read this project. Your role does not allow editing.")
    await expect(page.locator(".statusbar")).toContainText("Viewer")
    const before = await editorText(page)
    await page.locator(".cm-content").click()
    await page.keyboard.type("I should not be able to type")
    await page.keyboard.press("Backspace")
    expect(await editorText(page)).toBe(before)
    await expect(page.getByRole("button", { name: "New file" })).toHaveCount(0)
    await expect(page.getByRole("button", { name: "Upload files" })).toHaveCount(0)
    await expect(page.getByRole("button", { name: /Actions for main\.typ/ })).toHaveCount(0)
    // Reading works: the preview, the files, search without replace.
    await expect(page.locator(".page canvas").first()).toBeVisible({ timeout: 60_000 })
    await page.keyboard.press("ControlOrMeta+Shift+F")
    await expect(page.getByLabel("Search in every file")).toBeFocused()
    await expect(page.getByLabel("Replace with")).toHaveCount(0)
    // A commenter is locked to Suggesting mode and cannot manage files or replace-all.
    await world.api(ada, "PATCH", `/api/projects/${project.id}/members/${cy.id}`, { role: "commenter" })
    await page.reload()
    await expect(saveState(page)).toHaveText("Saved")
    await expect(page.locator(".statusbar")).toContainText("Commenter")
    await expect(page.locator(".mode-switch")).toContainText("Suggesting")
    await expect(page.locator(".mode-switch")).toBeDisabled()
    await expect(page.getByRole("button", { name: "New file" })).toHaveCount(0)
    await expect(page.getByRole("button", { name: "Upload files" })).toHaveCount(0)
  })

  test("the PDF downloads from the server when everything is saved", async ({ world }) => {
    const ada = await world.admin()
    const project = await world.project(ada, "Rock: pools/2027", FILES)
    const page = await world.open(ada, project)
    await expect(saveState(page)).toHaveText("Saved")
    const exported = page.waitForRequest(/export\.pdf\?today=\d{4}-\d{2}-\d{2}/)
    const downloading = page.waitForEvent("download")
    await page.getByRole("button", { name: "PDF" }).click()
    await exported
    const download = await downloading
    expect(download.suggestedFilename()).toBe("Rock pools 2027.pdf")
    expect(readFileSync(await download.path()).subarray(0, 5).toString()).toBe("%PDF-")
    await expect(page.locator(".statusbar")).toContainText("PDF downloaded.")
  })

  test("a document with errors gives no PDF and says why", async ({ world }) => {
    const ada = await world.admin()
    const project = await world.project(ada, "Broken", [{ path: "main.typ", text: "#nosuchfunction()\n" }])
    const page = await world.open(ada, project)
    await expect(saveState(page)).toHaveText("Saved")
    await page.keyboard.press("ControlOrMeta+Shift+D")
    await expect(page.locator(".statusbar")).toContainText("The document has errors, so there is no PDF.")
  })

  test("search across the project lists matches by file, opens them, and replaces all as one change", async ({ world }) => {
    const ada = await world.admin()
    const project = await world.project(ada, "Rock pools", FILES)
    const page = await world.open(ada, project)
    await page.keyboard.press("ControlOrMeta+Shift+F")
    const query = page.getByLabel("Search in every file")
    await expect(query).toBeFocused()
    await query.fill("tide")
    const panel = page.getByRole("region", { name: "Search in project" })
    await expect(panel.getByRole("status")).toHaveText("4 matches in 3 files.")
    await expect(panel.getByRole("region", { name: "Matches in chapters/crabs.typ" }).getByRole("button")).toHaveCount(2)

    // Options narrow the search.
    await panel.getByRole("button", { name: "Match case" }).click()
    await expect(panel.getByRole("status")).toHaveText("4 matches in 3 files.")
    await query.fill("The tide")
    await expect(panel.getByRole("status")).toHaveText("3 matches in 3 files.")
    await panel.getByRole("button", { name: "Match case" }).click()
    await query.fill("tide")
    await expect(panel.getByRole("status")).toHaveText("4 matches in 3 files.")

    // Down from the query reaches the results; Enter opens the match in its file.
    await query.press("ArrowDown")
    await page.keyboard.press("ArrowDown")
    await page.keyboard.press("ArrowDown")
    await page.keyboard.press("Enter")
    await expect(page.locator(".open-path")).toHaveText("main.typ")
    expect(await selectedTexts(page)).toEqual(["tide"])
    await expect(page.locator(".cm-content")).toBeFocused()

    // Replace all changes every file at once, for everyone.
    await page.keyboard.press("ControlOrMeta+Shift+F")
    await panel.getByLabel("Replace with").fill("swell")
    await panel.getByRole("button", { name: "Replace all" }).click()
    await expect(page.getByRole("dialog")).toContainText("4 matches in 3 files")
    await page.getByRole("dialog").getByRole("button", { name: "Replace all" }).click()
    await expect(panel.getByRole("status")).toContainText("Replaced 4 matches.")
    await expect(saveState(page)).toHaveText("Saved")
    expect(await world.serverText(ada, project)).toContain("The swell turns twice a day.")
    expect(await world.serverText(ada, project, "chapters/crabs.typ")).toBe("== Crabs\n\nCrabs hide at low swell. The swell pool is home.\n")
    expect(await world.serverText(ada, project, "refs.bib")).toContain("title={The swell}")
    // The open editor shows it, and one undo takes the whole replace back.
    await expect(page.locator(".cm-content")).toContainText("The swell turns twice a day.")
    await page.locator(".cm-content").click()
    await page.keyboard.press("ControlOrMeta+z")
    await expect(page.locator(".cm-content")).toContainText("The tide turns twice a day.")
    await expect.poll(() => world.serverText(ada, project, "chapters/crabs.typ")).toContain("low tide")
  })

  test("find and replace in the file, and add the next occurrence with Mod+D", async ({ world }) => {
    const ada = await world.admin()
    const project = await world.project(ada, "Rock pools", [{ path: "main.typ", text: "tide one\ntide two\ntide three\n" }])
    const page = await world.open(ada, project)
    await page.locator(".cm-content").click()
    await page.keyboard.press("ControlOrMeta+Home")
    // With nothing selected, the first Mod+D takes the word at the cursor; each further one adds the next match.
    await page.keyboard.press("ControlOrMeta+d")
    expect(await selectedTexts(page)).toEqual(["tide"])
    await page.keyboard.press("ControlOrMeta+d")
    await page.keyboard.press("ControlOrMeta+d")
    expect(await selectedTexts(page)).toEqual(["tide", "tide", "tide"])
    await page.keyboard.type("swell")
    expect(await editorText(page)).toBe("swell one\nswell two\nswell three\n")
    await page.keyboard.press("Escape")

    // Find and replace in the file.
    await page.keyboard.press("ControlOrMeta+f")
    const find = page.getByRole("textbox", { name: "Find" })
    await expect(find).toBeFocused()
    await find.fill("swell")
    await page.getByRole("textbox", { name: "Replace" }).fill("surge")
    await page.getByRole("button", { name: "replace all" }).click()
    expect(await editorText(page)).toBe("surge one\nsurge two\nsurge three\n")
    await page.keyboard.press("Escape")
    await expect(page.locator(".cm-content")).toBeFocused()
    await expect(saveState(page)).toHaveText("Saved")
    expect(await world.serverText(ada, project)).toBe("surge one\nsurge two\nsurge three\n")
  })

  test("the palette lists commands, files and headings; the sheet lists the keys", async ({ world }) => {
    const ada = await world.admin()
    const project = await world.project(ada, "Rock pools", FILES)
    const page = await world.open(ada, project)
    await page.keyboard.press("ControlOrMeta+k")
    const input = page.getByRole("combobox", { name: "Search commands, files and headings" })
    await expect(input).toBeFocused()
    const options = page.getByRole("listbox", { name: "Results" }).getByRole("option")
    await expect(options.filter({ hasText: "Download the PDF" })).toHaveCount(1)
    await expect(options.filter({ hasText: "chapters/crabs.typ" })).toHaveCount(1)

    await input.fill("crabs")
    await expect(options.first()).toContainText("chapters/crabs.typ")
    await expect(options.filter({ hasText: "Heading" })).toContainText("Crabs")
    await page.keyboard.press("Enter")
    await expect(page.locator(".open-path")).toHaveText("chapters/crabs.typ")
    await expect(page.locator(".cm-content")).toBeFocused()

    // A heading in another file.
    await page.keyboard.press("ControlOrMeta+k")
    await input.fill("rock pools")
    await page.keyboard.press("Enter")
    await expect(page.locator(".open-path")).toHaveText("main.typ")

    // A command.
    await page.keyboard.press("ControlOrMeta+k")
    await input.fill("outline")
    await expect(options.first()).toContainText("Show the outline")
    await page.keyboard.press("Enter")
    const outline = page.getByRole("region", { name: "Outline" })
    await expect(outline.getByRole("button", { name: "Rock pools" })).toBeFocused()
    // Escape closes the palette and changes nothing.
    await page.keyboard.press("ControlOrMeta+k")
    await page.keyboard.press("Escape")
    await expect(input).toHaveCount(0)

    // Go to file lists files only.
    await page.keyboard.press("ControlOrMeta+p")
    await expect(page.getByRole("combobox", { name: "File name" })).toBeFocused()
    await expect(page.getByRole("dialog").getByRole("option")).toHaveCount(3)
    await page.keyboard.press("Escape")

    await page.keyboard.press("F1")
    const sheet = page.getByRole("dialog", { name: "Keyboard shortcuts" })
    await expect(sheet).toContainText("Search in the project")
    await expect(sheet).toContainText("Add the next occurrence to the selection")
    await expect(sheet).toContainText("Leave the editor with the keyboard")
    await page.keyboard.press("Escape")
    await expect(sheet).toHaveCount(0)
  })

  test("the address names the open file, and an unknown project says so", async ({ world }) => {
    const ada = await world.admin()
    const project = await world.project(ada, "Rock pools", FILES)
    const page = await world.open(ada, project, "chapters/crabs.typ")
    await expect(page.locator(".open-path")).toHaveText("chapters/crabs.typ")
    await page.getByRole("treeitem", { name: "refs.bib", exact: true }).click()
    await expect(page).toHaveURL(/file=refs\.bib/)
    await page.reload()
    await expect(page.locator(".open-path")).toHaveText("refs.bib")
    await page.goto(`${world.base}/p/0000000000000000`)
    await expect(page.getByText("This project does not exist, or you are not a member of it.")).toBeVisible()
    await page.goto(`${world.base}/nowhere`)
    await expect(page.getByRole("heading", { name: "No such page" })).toBeVisible()
  })
})
