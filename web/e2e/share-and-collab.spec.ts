import { test, expect, button, radio, papers, first, comment } from "./harness"

test("guest feedback arrives live and survives revocation", async ({ world }) => {
  const owner = await world.admin()
  const project = await world.project(owner, "Papers", papers, first)
  const p = await world.open(owner, project)
  await radio(p, "Review").click()
  await button(p, "Share").click()
  const created = p.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/share-links"))
  await button(p, "Create link").click()
  const link = await (await created).json()
  expect(link.role).toBe("commenter")
  await p.keyboard.press("Escape")
  const guest = await (await world.context()).newPage()
  await guest.goto("/s/" + link.token)
  await guest.getByLabel("Your name").fill("Guest reader")
  await button(guest, "Open the paper").click()
  await expect(radio(guest, "Review")).toBeChecked()
  await comment(guest)
  await expect(button(guest, /^Saved,/)).toBeVisible()
  const notes = p.getByRole("region", { name: "Notes", exact: true })
  await expect(notes).toContainText("Check the transition maps")
  await button(guest, "Source").click()
  const source = guest.locator(".cm-content")
  await source.press("Control+End")
  await guest.keyboard.insertText(" Add proof")
  await expect(source.locator(".cm-sug-ins")).toContainText("Add proof")
  await expect(notes).toContainText("Add proof")
  await button(p, "Share").click()
  await button(p, /^Revoke link /).click()
  await button(p, "Revoke link").click()
  await expect(guest.getByRole("heading", { name: "This project is no longer here for you" })).toBeVisible()
  await p.keyboard.press("Escape")
  await expect(notes).toContainText("Check the transition maps")
  await button(p, /^Accept /).click()
  await expect(button(p, "Undo last decision")).toBeVisible()
  await p.keyboard.press("Alt+Shift+z")
  await button(p, /^Reject /).click()
  await expect(button(p, /^Accept /)).toHaveCount(0)
})

test("concurrent edits converge in both browsers and on the server", async ({ world }) => {
  const a = await world.admin()
  const b = await world.person(a, "Ben", "ben@example.org")
  const project = await world.project(a, "Draft", [{ path: "main.typ", text: "body" }])
  await world.addMember(a, project, b, "editor")
  const pages = await Promise.all([a, b].map((user) => world.open(user, project)))
  await Promise.all(
    pages.map(async (p, i) => {
      const source = p.locator(".cm-content")
      await expect(source).toContainText("body")
      await source.press(i ? "Control+End" : "Control+Home")
      await p.keyboard.insertText(i ? " end" : "start ")
    }),
  )
  for (const p of pages)
    await expect
      .poll(() =>
        p.locator(".cm-content").evaluate((el) => {
          const copy = el.cloneNode(true) as HTMLElement
          copy.querySelectorAll(".cm-remote-caret").forEach((n) => n.remove())
          return copy.textContent
        }),
      )
      .toBe("start body end")
  await expect.poll(() => world.serverText(a, project)).toBe("start body end")
})
