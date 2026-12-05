/**
 * Screenshots of every screen and state, in both themes, for a person to
 * look at. Off unless SHOTS=1:
 *
 *   SHOTS=1 bun run e2e shots
 *
 * The files go to /tmp/nisaba-web-shots (or SHOTS_DIR), named
 * `<scene>-<theme>-<width>.png`.
 */
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import type { Page } from "@playwright/test"
import { PASSWORD, banner, expect, saveState, test, typeAtEnd, type World } from "./harness"

const DIR = process.env.SHOTS_DIR ?? "/tmp/nisaba-web-shots"
const FILES = [
  {
    path: "main.typ",
    text: '#set page(paper: "a5")\n#set heading(numbering: "1.1")\n\n= Rock pools\n\nThe *tide* turns twice a day, and each turn leaves _pools_ behind. See @shore1960 and $h = a sin(omega t)$.\n\n#include "chapters/crabs.typ"\n#include "chapters/limpets.typ"\n\n// The list of sources comes last.\n#bibliography("refs.bib")\n',
  },
  { path: "chapters/crabs.typ", text: "== Crabs\n\nShore crabs hide under weed at low tide.\n\n=== Moulting\n\nA crab that has just moulted is soft for a day.\n" },
  { path: "chapters/limpets.typ", text: "== Limpets\n\nA limpet returns to its own scar on the rock when the tide falls.\n" },
  { path: "refs.bib", text: "@book{shore1960,\n  title = {On the tide and the shore},\n  author = {Hale, A.},\n  year = {1960},\n  publisher = {Coastal Press}\n}\n" },
]

type Theme = "light" | "dark"

/** Presses "Try now", unless the client's own next try came first and the banner is gone. */
const tryNow = (page: Page): Promise<void> =>
  banner(page)
    .getByRole("button", { name: "Try now" })
    .click({ timeout: 3_000 })
    .catch(() => {})

async function scenes(world: World, theme: Theme, width: number, phone: boolean): Promise<void> {
  mkdirSync(DIR, { recursive: true })
  const size = { width, height: phone ? 800 : 800 }
  const prepare = async (page: Page): Promise<Page> => {
    await page.setViewportSize(size)
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" })
    return page
  }
  const shot = async (page: Page, name: string): Promise<void> => {
    await page.waitForTimeout(250)
    await page.screenshot({ path: join(DIR, `${name}-${theme}-${width}.png`) })
  }

  // Before anyone exists.
  const fresh = await prepare(await (await world.context()).newPage())
  await fresh.goto(world.base)
  await expect(fresh.getByRole("heading", { name: "Set up Nisaba" })).toBeVisible()
  await shot(fresh, "01-setup")
  await fresh.getByLabel("Email").fill("ada@example.org")
  await fresh.getByLabel("Password").fill("short")
  await fresh.keyboard.press("Enter")
  await expect(fresh.getByLabel("Password")).toHaveAttribute("aria-invalid", "true")
  await shot(fresh, "02-setup-error")

  const ada = await world.admin()
  const ben = await world.person(ada, "Ben Editor", "ben@example.org")
  const cy = await world.person(ada, "Cy Viewer", "cy@example.org")
  await fresh.reload()
  await expect(fresh.getByRole("heading", { name: "Sign in" })).toBeVisible()
  await shot(fresh, "03-sign-in")
  await fresh.getByLabel("Email").fill(ada.email)
  await fresh.getByLabel("Password").fill("not the password")
  await fresh.keyboard.press("Enter")
  await expect(fresh.getByLabel("Password")).toHaveAttribute("aria-invalid", "true")
  await shot(fresh, "04-sign-in-error")
  await fresh.goto(`${world.base}/nowhere`)
  await fresh.getByLabel("Email").fill(ada.email)
  await fresh.getByLabel("Password").fill(PASSWORD)
  await fresh.keyboard.press("Enter")
  await expect(fresh.getByRole("heading", { name: "No such page" })).toBeVisible()
  await shot(fresh, "05-no-such-page")
  await fresh.close()

  // The project list.
  const page = await prepare(await ada.context.newPage())
  await page.goto(world.base)
  await expect(page.getByText("A project is a set of Typst files")).toBeVisible()
  await shot(page, "06-projects-empty")
  const project = await world.project(ada, "Rock pools", FILES)
  await world.project(ada, "Tide tables for the northern shore, 2027")
  await world.project(ada, "Field notes")
  await world.addMember(ada, project, ben, "editor")
  await world.addMember(ada, project, cy, "viewer")
  await page.reload()
  await expect(page.getByRole("link", { name: "Rock pools" })).toBeVisible()
  await shot(page, "07-projects")
  await page.getByRole("button", { name: "Actions for Rock pools" }).click()
  await shot(page, "08-project-menu")
  await page.getByRole("menuitem", { name: "Members" }).click()
  await expect(page.getByRole("dialog").getByText("ben@example.org")).toBeVisible()
  await page.getByRole("dialog").getByLabel("Email of their account").fill("nobody@example.org")
  await page.getByRole("dialog").getByRole("button", { name: "Add member" }).click()
  await expect(page.getByRole("dialog").getByRole("alert")).toBeVisible()
  await shot(page, "09-members")
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "New project" }).click()
  await shot(page, "10-new-project")
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "Actions for Field notes" }).click()
  await page.getByRole("menuitem", { name: "Delete" }).click()
  await shot(page, "11-delete-project")
  await page.keyboard.press("Escape")
  await page.goto(`${world.base}/account`)
  await expect(page.getByRole("heading", { name: "Account" })).toBeVisible()
  await shot(page, "12-account")
  await page.goto(`${world.base}/admin`)
  await expect(page.getByText("cy@example.org")).toBeVisible()
  await shot(page, "13-accounts")

  // The workspace.
  await page.goto(`${world.base}/p/${project.id}`)
  await expect(page.locator(".page canvas").first()).toBeVisible({ timeout: 90_000 })
  await expect(saveState(page)).toHaveText("Saved")
  if (phone) {
    await shot(page, "14-workspace-preview")
    await page.getByRole("button", { name: "Source" }).click()
    await shot(page, "15-workspace-source")
    await page.getByRole("button", { name: "Files" }).click()
    await shot(page, "16-workspace-files")
    await page.getByRole("button", { name: "Search in project" }).click()
    await page.getByLabel("Search in every file").fill("tide")
    await expect(page.locator("button.match").first()).toBeVisible()
    await shot(page, "17-workspace-search")
    await page.getByRole("button", { name: "Source" }).click()
  } else {
    // Someone else is in the file.
    const benPage = await prepare(await ben.context.newPage())
    await benPage.goto(`${world.base}/p/${project.id}`)
    await benPage.locator(".cm-content").click()
    await benPage.keyboard.press("ControlOrMeta+Home")
    for (let i = 0; i < 5; i++) await benPage.keyboard.press("ArrowDown")
    await benPage.keyboard.press("Shift+End")
    await expect(page.locator(".cm-remote-name")).toBeVisible()
    await page.locator(".cm-content").click()
    await shot(page, "14-workspace")
    await benPage.close()
    await page.keyboard.press("ControlOrMeta+Shift+F")
    await page.getByLabel("Search in every file").fill("tide")
    await page.getByLabel("Replace with").fill("swell")
    await expect(page.locator("button.match").first()).toBeVisible()
    await shot(page, "15-workspace-search")
    await page.keyboard.press("ControlOrMeta+Shift+O")
    await shot(page, "16-workspace-outline")
    await page.keyboard.press("ControlOrMeta+Shift+E")
    await page.getByRole("treeitem", { name: "crabs.typ", exact: true }).hover()
    await page.getByRole("button", { name: "Actions for chapters/crabs.typ" }).click()
    await shot(page, "17-file-menu")
    await page.getByRole("menuitem", { name: "Rename or move" }).click()
    await shot(page, "18-rename-file")
    await page.keyboard.press("Escape")
    await page.keyboard.press("ControlOrMeta+k")
    await shot(page, "19-palette")
    await page.keyboard.type("go")
    await shot(page, "20-palette-typed")
    await page.keyboard.press("Escape")
    await page.keyboard.press("F1")
    await shot(page, "21-shortcuts")
    await page.keyboard.press("Escape")
    await page.locator(".cm-content").click()
    await page.keyboard.press("ControlOrMeta+f")
    await page.getByRole("textbox", { name: "Find" }).fill("tide")
    await shot(page, "22-find-replace")
    await page.keyboard.press("Escape")
    await page.getByRole("button", { name: /Project Rock pools/ }).click()
    await shot(page, "23-workspace-project-menu")
    await page.keyboard.press("Escape")
    await page.keyboard.press("Alt+Shift+P")
    await page.keyboard.press("ControlOrMeta+b")
    await shot(page, "24-workspace-text-only")
    await page.keyboard.press("Alt+Shift+P")
    await page.keyboard.press("ControlOrMeta+b")
  }

  // Problems: one in this file, one in another.
  await typeAtEnd(page, "\n#nosuchfunction()\n")
  await world.api(ada, "GET", `/api/projects/${project.id}`)
  await expect(page.locator(".cm-problem").first()).toBeVisible({ timeout: 30_000 })
  if (phone) await page.getByRole("button", { name: "Preview" }).click()
  await shot(page, "25-problems")
  if (phone) await page.getByRole("button", { name: "Source" }).click()
  await page.locator(".cm-content").click()
  await page.keyboard.press("ControlOrMeta+z")
  await expect(page.locator(".cm-problem")).toHaveCount(0, { timeout: 30_000 })

  // A viewer.
  const viewer = await prepare(await cy.context.newPage())
  await viewer.goto(`${world.base}/p/${project.id}`)
  await expect(banner(viewer)).toBeVisible()
  await expect(viewer.locator(".page canvas").first()).toBeVisible({ timeout: 90_000 })
  if (phone) await viewer.getByRole("button", { name: "Source" }).click()
  await shot(viewer, "26-state-read-only")
  await viewer.close()

  // The states of the connection. The server is driven for those it can be driven to; the rest get the close code from the test.
  await world.server.stop()
  await expect(banner(page)).toContainText("The server is restarting")
  await shot(page, "27-state-restarting-saved")
  await page.locator(".cm-content").click()
  await page.keyboard.type("Written while the server was away. ")
  await shot(page, "28-state-restarting-kept")
  await world.server.start()
  await tryNow(page)
  await expect(saveState(page)).toHaveText("Saved")
  await world.server.kill()
  await expect(saveState(page)).toHaveText("Offline. Everything is saved.")
  await shot(page, "29-state-offline-saved")
  await typeAtEnd(page, " And offline.")
  await expect(banner(page)).toContainText("The server cannot be reached", { timeout: 20_000 })
  await shot(page, "30-state-offline-kept")
  await world.server.start()
  await tryNow(page)
  await expect(saveState(page)).toHaveText("Saved")
  await page.close()

  // Ben is demoted while he has the project open.
  const benPage = await prepare(await ben.context.newPage())
  await benPage.goto(`${world.base}/p/${project.id}`)
  await expect(saveState(benPage)).toHaveText("Saved")
  await world.api(ada, "PATCH", `/api/projects/${project.id}/members/${ben.id}`, { role: "viewer" })
  await expect(saveState(benPage)).toHaveText("Read-only")
  await shot(benPage, "31-state-demoted")
  await world.api(ada, "DELETE", `/api/projects/${project.id}/members/${ben.id}`)
  await expect(saveState(benPage)).toHaveText("No access")
  await shot(benPage, "32-state-removed")
  await benPage.close()

  // Close codes the server sends only in rare conditions, and the states before the first answer.
  const coded = async (name: string, code: number | undefined, reason: string, edit: boolean, line: RegExp): Promise<void> => {
    const p = await prepare(await ada.context.newPage())
    let armed = false
    await p.routeWebSocket(/\/sync\//, (ws) => {
      if (armed && code === undefined) return
      const server = ws.connectToServer()
      if (armed && code !== undefined) {
        ws.onMessage(() => {})
        server.onMessage(() => {})
        void ws.close({ code, reason })
      }
    })
    await p.goto(`${world.base}/p/${project.id}`)
    await expect(saveState(p)).toHaveText("Saved")
    armed = true
    await p.reload()
    await expect(saveState(p)).toBeVisible()
    if (phone) await p.getByRole("button", { name: "Source" }).click()
    await expect(p.locator(".cm-content")).toBeVisible()
    if (edit) await typeAtEnd(p, "An unsent word. ")
    await expect(saveState(p)).toHaveText(line, { timeout: 30_000 })
    await shot(p, name)
    await p.close()
  }
  await coded("33-state-connecting", undefined, "", false, /Connecting/)
  await coded("34-state-busy", 1013, "another update holds the space; try again", true, /busy/)
  await coded("35-state-full", 4130, "the project is at its size limit", true, /full/)
  await coded("36-state-signed-out", 4401, "your session expired; sign in again", true, /Signed out/)
  await coded("37-state-updated", 4400, "this server speaks protocol 3", false, /Reload needed/)
  await coded("38-state-sync-failed", 4000, "malformed frame", true, /Sync failed/)

  // Saving, and saving that the server has not confirmed.
  const slow = await prepare(await ada.context.newPage())
  let dropAcks = false
  await slow.routeWebSocket(/\/sync\//, (ws) => {
    const server = ws.connectToServer()
    server.onMessage((m) => {
      if (!(dropAcks && (m as Buffer)[0] === 4)) ws.send(m)
    })
  })
  await slow.goto(`${world.base}/p/${project.id}`)
  await expect(saveState(slow)).toHaveText("Saved")
  dropAcks = true
  if (phone) await slow.getByRole("button", { name: "Source" }).click()
  await typeAtEnd(slow, " Waiting.")
  await expect(saveState(slow)).toHaveText("Saving…")
  await shot(slow, "39-state-saving")
  await expect(saveState(slow)).toHaveText("Saving… the server has not confirmed yet", { timeout: 20_000 })
  await shot(slow, "40-state-not-confirmed")
  await slow.close()

  // No IndexedDB.
  const unsafe = await prepare(await ada.context.newPage())
  await unsafe.addInitScript(() => Object.defineProperty(window, "indexedDB", { value: undefined }))
  let hold = false
  await unsafe.routeWebSocket(/\/sync\//, (ws) => {
    const server = ws.connectToServer()
    ws.onMessage((m) => {
      if (!(hold && (m as Buffer)[0] === 3)) server.send(m)
    })
  })
  await unsafe.goto(`${world.base}/p/${project.id}`)
  await expect(saveState(unsafe)).toHaveText("Saved")
  hold = true
  if (phone) await unsafe.getByRole("button", { name: "Source" }).click()
  await typeAtEnd(unsafe, " Only in memory.")
  await expect(saveState(unsafe)).toHaveText("Not saved on this device")
  await shot(unsafe, "41-state-not-on-device")
  await unsafe.close()

  // The server is away when the app starts: with a remembered person, and with none.
  const last = await prepare(await ada.context.newPage())
  await last.goto(world.base)
  await last.evaluate(() => navigator.serviceWorker.ready)
  await last.reload()
  await expect(last.getByRole("link", { name: "Rock pools" })).toBeVisible()
  await world.server.kill()
  await last.reload()
  await expect(last.getByText("The server cannot be reached. You see what this device holds.")).toBeVisible({ timeout: 20_000 })
  await shot(last, "42-projects-server-away")
  const nobody = await prepare(await (await world.context()).newPage())
  await world.server.start()
  await nobody.goto(world.base)
  await nobody.evaluate(() => navigator.serviceWorker.ready)
  await nobody.reload()
  await world.server.kill()
  await nobody.reload()
  await expect(nobody.getByRole("heading", { name: "The server did not answer" })).toBeVisible({ timeout: 20_000 })
  await shot(nobody, "43-server-did-not-answer")
}

test.describe("screenshots", () => {
  test.skip(!process.env.SHOTS, "set SHOTS=1 to write the screenshots")
  test.setTimeout(600_000)
  for (const theme of ["light", "dark"] as const) {
    for (const width of [1280, 900]) {
      test(`${theme}, ${width} wide`, async ({ world }) => scenes(world, theme, width, false))
    }
    test(`${theme}, a phone`, async ({ world }) => scenes(world, theme, 390, true))
  }
})
