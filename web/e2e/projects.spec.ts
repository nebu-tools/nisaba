import { expect, test } from "./harness"

test.describe("the project list", () => {
  test("starts empty, creates a project, filters, renames and deletes", async ({ world }) => {
    const ada = await world.admin()
    const page = await ada.context.newPage()
    await page.goto(world.base)
    await expect(page.getByText("A project is a set of Typst files")).toBeVisible()
    await page.getByRole("button", { name: "Start a project" }).click()
    // An empty name is refused by the server; its message is at the field.
    await page.getByRole("button", { name: "Create project" }).click()
    await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveAttribute("aria-invalid", "true")
    await page.getByRole("textbox", { name: "Name", exact: true }).fill("Rock pools")
    await page.keyboard.press("Enter")
    // A new project opens at once.
    await expect(page).toHaveURL(/\/p\/[0-9a-f]+/)
    await expect(page.locator(".cm-content")).toBeVisible()
    await page.getByRole("link", { name: "Back to projects" }).click()

    await world.project(ada, "Tide tables")
    await world.project(ada, "Field notes")
    await page.reload()
    const rows = page.getByRole("list", { name: "Projects" }).getByRole("listitem")
    await expect(rows).toHaveCount(3)
    // "/" puts the cursor in the filter.
    await page.keyboard.press("/")
    await expect(page.getByLabel("Filter projects by name")).toBeFocused()
    await page.keyboard.type("tide")
    await expect(rows).toHaveCount(1)
    await expect(rows.first()).toContainText("Tide tables")
    await page.keyboard.type("zz")
    await expect(page.getByText("No project name contains “tidezz”.")).toBeVisible()
    await page.getByLabel("Filter projects by name").fill("")

    await page.getByRole("button", { name: "Actions for Tide tables" }).click()
    await page.getByRole("menuitem", { name: "Rename" }).click()
    await page.getByRole("textbox", { name: "Name", exact: true }).fill("Tide tables 2027")
    await page.keyboard.press("Enter")
    await expect(page.getByRole("link", { name: "Tide tables 2027" })).toBeVisible()

    await page.getByRole("button", { name: "Actions for Field notes" }).click()
    await page.getByRole("menuitem", { name: "Delete" }).click()
    await expect(page.getByRole("dialog")).toContainText("cannot be undone")
    await page.getByRole("button", { name: "Delete project" }).click()
    await expect(rows).toHaveCount(2)
  })

  test("members: add by email, change a role, remove, and leave", async ({ world }) => {
    const ada = await world.admin()
    const ben = await world.person(ada, "Ben Editor", "ben@example.org")
    const cy = await world.person(ada, "Cy Viewer", "cy@example.org")
    const project = await world.project(ada, "Rock pools")
    const page = await ada.context.newPage()
    await page.goto(world.base)
    await page.getByRole("button", { name: "Actions for Rock pools" }).click()
    await page.getByRole("menuitem", { name: "Members" }).click()
    const dialog = page.getByRole("dialog")
    const members = dialog.getByRole("list", { name: "Members" }).getByRole("listitem")
    await expect(members).toHaveCount(1)

    // An email without an account: the server's message is at the email field.
    await dialog.getByLabel("Email of their account").fill("nobody@example.org")
    await dialog.getByRole("button", { name: "Add member" }).click()
    await expect(dialog.getByLabel("Email of their account")).toHaveAttribute("aria-invalid", "true")
    await expect(dialog.getByRole("alert")).toContainText("no account has this email")

    await dialog.getByLabel("Email of their account").fill(ben.email)
    await dialog.getByRole("button", { name: "Add member" }).click()
    await expect(members).toHaveCount(2)
    // Adding the same person twice is refused, at the same field.
    await dialog.getByLabel("Email of their account").fill(ben.email)
    await dialog.getByRole("button", { name: "Add member" }).click()
    await expect(dialog.getByLabel("Email of their account")).toHaveAttribute("aria-invalid", "true")

    await dialog.getByLabel("Email of their account").fill(cy.email)
    await dialog.getByLabel("Role", { exact: true }).selectOption("viewer")
    await dialog.getByRole("button", { name: "Add member" }).click()
    await expect(members).toHaveCount(3)
    await expect(dialog.getByLabel("Role of Cy Viewer")).toHaveValue("viewer")

    await dialog.getByLabel("Role of Cy Viewer").selectOption("commenter")
    await expect
      .poll(async () => (await world.api<{ email: string; role: string }[]>(ada, "GET", `/api/projects/${project.id}/members`)).find((m) => m.email === cy.email)?.role)
      .toBe("commenter")

    // The last owner cannot stop being one: the server's sentence appears at that member.
    await dialog.getByLabel("Role of Ada Admin").selectOption("editor")
    await expect(members.filter({ hasText: "Ada Admin" }).getByRole("alert")).toBeVisible()
    await expect(dialog.getByLabel("Role of Ada Admin")).toHaveValue("owner")

    await dialog.getByRole("button", { name: "Remove Cy Viewer" }).click()
    await expect(members).toHaveCount(2)
    await dialog.getByRole("button", { name: "Close" }).click()

    // Ben sees the project with his role, cannot rename or delete it, and leaves.
    const benPage = await ben.context.newPage()
    await benPage.goto(world.base)
    await expect(benPage.getByRole("list", { name: "Projects" }).getByRole("listitem")).toContainText("Editor")
    await benPage.getByRole("button", { name: "Actions for Rock pools" }).click()
    await expect(benPage.getByRole("menuitem", { name: "Rename" })).toHaveCount(0)
    await expect(benPage.getByRole("menuitem", { name: "Delete" })).toHaveCount(0)
    await benPage.getByRole("menuitem", { name: "Leave" }).click()
    await benPage.getByRole("button", { name: "Leave project" }).click()
    await expect(benPage.getByText("A project is a set of Typst files")).toBeVisible()

    // The only owner cannot leave; the dialog shows why.
    await page.getByRole("button", { name: "Actions for Rock pools" }).click()
    await page.getByRole("menuitem", { name: "Leave" }).click()
    await page.getByRole("button", { name: "Leave project" }).click()
    await expect(page.getByRole("dialog").getByRole("alert")).toBeVisible()
  })

  test("the list and a document read well on a phone", async ({ world }) => {
    const ada = await world.admin()
    const project = await world.project(ada, "A field guide to the rock pools of the northern shore", [
      { path: "main.typ", text: "= Rock pools\n\nBarnacles close at low tide.\n" },
    ])
    const page = await ada.context.newPage()
    await page.setViewportSize({ width: 390, height: 800 })
    await page.goto(world.base)
    await expect(page.getByRole("link", { name: /A field guide/ })).toBeVisible()
    // Nothing is wider than the screen.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.getByRole("link", { name: /A field guide/ }).click()
    await expect(page).toHaveURL(new RegExp(project.id))
    // The pages come first on a phone; the source is one tap away.
    await expect(page.locator(".page canvas").first()).toBeVisible({ timeout: 60_000 })
    await expect(page.locator(".cm-content")).toBeHidden()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.getByRole("button", { name: "Source" }).click()
    await expect(page.locator(".cm-content")).toContainText("Barnacles close at low tide.")
    await page.getByRole("button", { name: "Files" }).click()
    await expect(page.getByRole("treeitem", { name: "main.typ" })).toBeVisible()
    await page.getByRole("button", { name: "Preview" }).click()
    await expect(page.locator(".page canvas").first()).toBeVisible()
  })
})
