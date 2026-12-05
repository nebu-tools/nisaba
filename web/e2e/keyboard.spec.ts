/** The main paths with the keyboard alone: no click, no pointer. */
import type { Locator, Page } from "@playwright/test"
import { PASSWORD, editorText, expect, saveState, test } from "./harness"

/** Presses Tab until `target` has the focus. */
async function tabTo(page: Page, target: Locator, back = false): Promise<void> {
  for (let i = 0; i < 40; i++) {
    if (await target.evaluate((el) => el === document.activeElement).catch(() => false)) return
    await page.keyboard.press(back ? "Shift+Tab" : "Tab")
  }
  throw new Error("the element was not reached with Tab")
}

test.describe("keyboard only", () => {
  test("sign in, make a project, write, add a file, search, get the PDF and sign out", async ({ world }) => {
    const ada = await world.admin()
    const page = await (await world.context()).newPage()
    await page.goto(world.base)
    // Sign in: wait for the sign-in screen to mount and focus the email field.
    await expect(page.getByLabel("Email")).toBeFocused()
    await page.keyboard.type(ada.email)
    await page.keyboard.press("Tab")
    await page.keyboard.type(PASSWORD)
    await page.keyboard.press("Enter")
    await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible()

    // New project.
    await tabTo(page, page.getByRole("button", { name: "Start a project" }))
    await page.keyboard.press("Enter")
    await page.keyboard.type("Rock pools")
    await page.keyboard.press("Enter")
    // The workspace opens with the cursor in the text.
    await expect(page.locator(".cm-content")).toBeFocused()
    await page.keyboard.press("ControlOrMeta+End")
    await page.keyboard.type("\n= Tides\n\nThe tide turns twice a day.\n")
    await expect(saveState(page)).toHaveText("Saved")

    // A new file, by its key.
    await page.keyboard.press("Alt+n")
    await page.keyboard.type("chapters/crabs.typ")
    await page.keyboard.press("Enter")
    await expect(page.locator(".open-path")).toHaveText("chapters/crabs.typ")
    await page.keyboard.press("Escape")
    await expect(page.locator(".cm-content")).toBeFocused()
    await page.keyboard.type("Crabs hide at low tide.")

    // Search the project, open the match in the other file.
    await page.keyboard.press("ControlOrMeta+Shift+F")
    await page.keyboard.type("turns twice")
    await expect(page.getByRole("region", { name: "Search in project" }).getByRole("status")).toHaveText("1 match in 1 file.")
    await page.keyboard.press("ArrowDown")
    await page.keyboard.press("Enter")
    await expect(page.locator(".open-path")).toHaveText("main.typ")
    await expect(page.locator(".cm-content")).toBeFocused()
    await page.keyboard.type("returns")
    expect(await editorText(page)).toContain("The tide returns a day.")

    // Back to the other file through the palette, and to a heading.
    await page.keyboard.press("ControlOrMeta+k")
    await page.keyboard.type("crabs")
    await page.keyboard.press("Enter")
    await expect(page.locator(".open-path")).toHaveText("chapters/crabs.typ")
    await page.keyboard.press("ControlOrMeta+k")
    await page.keyboard.type("Tides")
    await page.keyboard.press("Enter")
    await expect(page.locator(".open-path")).toHaveText("main.typ")

    // The panels and the preview by their keys.
    await page.keyboard.press("ControlOrMeta+b")
    await expect(page.getByRole("tree")).toBeHidden()
    await page.keyboard.press("ControlOrMeta+b")
    await expect(page.getByRole("tree")).toBeVisible()
    await page.keyboard.press("Alt+Shift+P")
    await expect(page.getByRole("region", { name: "Preview" })).toBeHidden()
    await page.keyboard.press("Alt+Shift+P")
    await expect(page.getByRole("region", { name: "Preview" })).toBeVisible()

    // Ctrl+S saves nothing, because everything is saved already; it says so.
    await page.keyboard.press("ControlOrMeta+s")
    await expect(page.locator(".statusbar")).toContainText("Nisaba saves by itself.")

    // The PDF.
    await expect(saveState(page)).toHaveText("Saved")
    const downloading = page.waitForEvent("download")
    await page.keyboard.press("ControlOrMeta+Shift+D")
    expect((await downloading).suggestedFilename()).toBe("Rock pools.pdf")

    // Leave the editor with Escape and Tab, as the shortcut sheet says.
    await page.keyboard.press("Alt+Shift+E")
    await expect(page.locator(".cm-content")).toBeFocused()
    await page.keyboard.press("Escape")
    await page.keyboard.press("Tab")
    await expect(page.locator(".cm-content")).not.toBeFocused()

    // Back to the list through the palette, then the account menu, then sign out.
    await page.keyboard.press("ControlOrMeta+k")
    await page.keyboard.type("back to the project list")
    await page.keyboard.press("Enter")
    await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible()
    await tabTo(page, page.getByRole("button", { name: /Account of/ }))
    await page.keyboard.press("Enter")
    await page.keyboard.press("ArrowDown")
    await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeFocused()
    await page.keyboard.press("Enter")
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible()
  })

  test("share a project and change a role", async ({ world }) => {
    const ada = await world.admin()
    const ben = await world.person(ada, "Ben Editor", "ben@example.org")
    const project = await world.project(ada, "Rock pools")
    const page = await world.open(ada, project)
    await page.keyboard.press("ControlOrMeta+k")
    await page.keyboard.type("members")
    await page.keyboard.press("Enter")
    const dialog = page.getByRole("dialog")
    await tabTo(page, dialog.getByLabel("Email of their account"))
    await page.keyboard.type(ben.email)
    await page.keyboard.press("Tab")
    await page.keyboard.press("v")
    await expect(dialog.getByLabel("Role", { exact: true })).toHaveValue("viewer")
    await page.keyboard.press("Tab")
    await expect(dialog.getByRole("button", { name: "Add member" })).toBeFocused()
    await page.keyboard.press("Enter")
    await expect(dialog.getByRole("list", { name: "Members" }).getByRole("listitem")).toHaveCount(2)
    await tabTo(page, dialog.getByLabel("Role of Ben Editor"), true)
    await page.keyboard.press("e")
    await expect.poll(async () => (await world.api<{ email: string; role: string }[]>(ada, "GET", `/api/projects/${project.id}/members`)).find((m) => m.email === ben.email)?.role).toBe("editor")
    // Escape closes the dialog and the focus returns to the text.
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
    await expect(page.locator(".cm-content")).toBeFocused()
  })

  test("the project list: open the actions of a project, rename it, open it", async ({ world }) => {
    const ada = await world.admin()
    await world.project(ada, "Rock pools")
    const page = await ada.context.newPage()
    await page.goto(world.base)
    await tabTo(page, page.getByRole("button", { name: "Actions for Rock pools" }))
    await page.keyboard.press("Enter")
    await expect(page.getByRole("menuitem", { name: "Rename" })).toBeFocused()
    await page.keyboard.press("End")
    await expect(page.getByRole("menuitem", { name: "Delete" })).toBeFocused()
    await page.keyboard.press("Home")
    await page.keyboard.press("Enter")
    await page.keyboard.press("ControlOrMeta+a")
    await page.keyboard.type("Tide pools")
    await page.keyboard.press("Enter")
    await expect(page.getByRole("link", { name: "Tide pools" })).toBeVisible()
    await tabTo(page, page.getByRole("link", { name: "Tide pools" }), true)
    await page.keyboard.press("Enter")
    await expect(page.locator(".cm-content")).toBeFocused()
  })
})
