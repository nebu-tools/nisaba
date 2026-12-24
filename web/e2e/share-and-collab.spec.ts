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

test("clicking a collaborator avatar in the top bar jumps to their file and cursor", async ({ world }) => {
  const a = await world.admin()
  const b = await world.person(a, "Ben", "ben@example.org")
  const notes = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of notes.`).join("\n")
  const project = await world.project(a, "Collab", [
    { path: "main.typ", text: "= Intro\n\nOpening text." },
    { path: "notes.typ", text: notes },
  ])
  await world.addMember(a, project, b, "editor")
  const [pA, pB] = await Promise.all([world.open(a, project), world.open(b, project)])

  // Put Alice in Review mode (source hidden) while Ben opens notes.typ and moves to line 40.
  await radio(pA, "Review").click()
  await pB.getByRole("treeitem", { name: "notes.typ" }).click()
  const sourceB = pB.locator(".cm-content")
  await expect(sourceB).toContainText("Line 1 of notes.")
  await sourceB.press("Control+End")
  await expect(pB.locator("#status")).toContainText("Line 40,")

  // Alice clicks Ben's avatar in the top bar and lands on notes.typ at line 40.
  const avatarBtn = button(pA, "Go to Ben's cursor, notes.typ")
  await expect(avatarBtn).toBeVisible()
  await expect(async () => {
    await avatarBtn.click()
    await expect(pA.locator(".cm-content")).toContainText("Line 40 of notes.", { timeout: 1000 })
    await expect(pA.locator("#status")).toContainText("Line 40,", { timeout: 1000 })
  }).toPass()
})
