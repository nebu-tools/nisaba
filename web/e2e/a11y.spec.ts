import AxeBuilder from "@axe-core/playwright"
import type { Page } from "@playwright/test"
import { test, expect, button, radio, history, papers, first, comment } from "./harness"

async function audit(page: Page, screen: string) {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme })
    // Sample the settled theme, after dialog and colour transitions finish.
    await page.evaluate(async () => {
      await document.fonts.ready
      await new Promise(requestAnimationFrame)
      await Promise.allSettled(
        document
          .getAnimations()
          .filter((a) => a instanceof CSSTransition)
          .map((a) => a.finished),
      )
    })
    if (process.env.SHOTS)
      await page.screenshot({ animations: "disabled", path: `/tmp/nisaba-e2e-shots/${screen}-${colorScheme}.png` })
    const { violations } = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22a", "wcag22aa", "best-practice"])
      .analyze()
    expect
      .soft(
        violations.map((v) => [v.id, v.nodes.slice(0, 3).map((n) => [n.target, n.failureSummary])]),
        screen + colorScheme,
      )
      .toEqual([])
  }
}

test("entry, projects and settings", async ({ world }) => {
  const visitor = await (await world.context()).newPage()
  await visitor.goto("/")
  await button(visitor, "Create administrator account").waitFor()
  await audit(visitor, "setup")
  const owner = await world.admin()
  await visitor.reload()
  await button(visitor, "Sign in").waitFor()
  await audit(visitor, "signin")
  const p = await owner.context.newPage()
  await p.goto("/")
  await button(p, "New project").waitFor()
  await audit(p, "empty")
  const project = await world.project(owner, "Papers")
  await p.reload()
  await button(p, "Actions for Papers").waitFor()
  await audit(p, "projects")
  const link = await world.api<{ token: string }>(owner, "POST", `/api/projects/${project.id}/share-links`, { role: "commenter" })
  await visitor.goto("/s/" + link.token)
  await button(visitor, "Open the paper").waitFor()
  await audit(visitor, "guest")
  await p.goto("/account")
  await button(p, "Save name").waitFor()
  await audit(p, "account")
  await p.getByLabel("Name of a new agent").fill("Hermit")
  await radio(p, "Only some").click()
  await p.getByRole("checkbox", { name: "Papers" }).check()
  await button(p, "Create agent key").click()
  await p.getByRole("group", { name: "Connect Hermit" }).waitFor()
  await audit(p, "agents")
  await p.goto("/admin")
  await button(p, "Actions for Ada Admin").waitFor()
  await audit(p, "admin")
})

test("workspace landmarks, dialogs and reading modes", async ({ world }) => {
  const owner = await world.admin()
  const p = await world.open(owner, await world.project(owner, "Papers", papers, first))
  await p.locator(".page-text").first().waitFor()
  await expect(p.getByRole("main")).toBeVisible()
  await expect(p.getByRole("tree")).toBeVisible()
  await expect(p.getByRole("separator").first()).toBeVisible()
  await expect(p.locator("[aria-live]").first()).toBeAttached()
  await audit(p, "write")
  for (const name of ["Share", "Export", "Command palette"]) {
    const trigger = button(p, name)
    await trigger.focus()
    await trigger.press("Enter")
    await p.getByRole("dialog").waitFor()
    await audit(p, name.toLowerCase().replaceAll(" ", "-") + "-modal")
    await p.keyboard.press("Escape")
    await expect(p.getByRole("dialog")).toHaveCount(0)
    await expect(trigger).toBeFocused()
  }
  await button(p, "Agent").click()
  await button(p, "Set up Pi").click()
  await p.locator("#agent-panel pre").waitFor()
  await audit(p, "agent-setup")
  await button(p, "Close the agent panel").click()
  await history(p)
  await audit(p, "history")
  await p.keyboard.press("Escape")
  await radio(p, "Review").click()
  await comment(p)
  await radio(p, "Pages").click()
  await expect(p.locator("[data-kind=comment]").first()).toBeVisible()
  await p.locator(".page-text").first().waitFor()
  await audit(p, "review-pages")
  await button(p, "Read the paper as text").press("Enter")
  await p.getByRole("document", { name: "The paper as text" }).waitFor()
  await audit(p, "review-text")
})
