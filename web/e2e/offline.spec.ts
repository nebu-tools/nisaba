/**
 * Edits made offline survive a reload and a closed tab and are sent on
 * return (issue 67). Nothing but the sync protocol writes text, so there is
 * no save request that could put older text over newer text (issue 76).
 */
import { PASSWORD, banner, editorText, expect, saveState, test, typeAtEnd } from "./harness"

const FILES = [{ path: "main.typ", text: "= Rock pools\n\nThe tide turns twice a day.\n" }]

test.describe("offline", () => {
  test("an edit made offline survives a reload with no network at all, and a closed tab, and is sent on return", async ({ world }) => {
    const ada = await world.admin()
    const project = await world.project(ada, "Rock pools", FILES)
    const page = await world.open(ada, project)
    await expect(saveState(page)).toHaveText("Saved")
    await expect(page.locator(".page canvas").first()).toBeVisible({ timeout: 60_000 })
    // The service worker has the page's files now; a second load proves it serves them.
    await page.evaluate(() => navigator.serviceWorker.ready)
    await page.reload()
    await expect(page.locator(".page canvas").first()).toBeVisible({ timeout: 60_000 })

    await world.server.kill()
    await ada.context.setOffline(true)
    await expect(saveState(page)).toHaveText("Offline. Everything is saved.")
    await typeAtEnd(page, "\nWritten with no network.")
    await expect(saveState(page)).toHaveText("Offline. Changes are kept on this device.")
    // A change is on the device a few milliseconds after it is made.
    await page.waitForTimeout(300)

    // A reload without the server: the app, the project and the edit come from this device.
    await page.reload()
    await expect(page.locator(".cm-content")).toContainText("Written with no network.")
    await expect(saveState(page)).toHaveText("Offline. Changes are kept on this device.")
    // The preview works offline too.
    await expect(page.locator(".page canvas").first()).toBeVisible({ timeout: 60_000 })
    await typeAtEnd(page, "\nAnd more after the reload.")
    await page.waitForTimeout(300)

    // Close the tab; open the project in a new one, still offline.
    await page.close()
    const again = await ada.context.newPage()
    await again.goto(`${world.base}/p/${project.id}`)
    await expect(again.locator(".cm-content")).toContainText("And more after the reload.")
    // The project list names what this device holds.
    await again.getByRole("link", { name: "Back to projects" }).click()
    await expect(again.getByText("The server cannot be reached. You see what this device holds.")).toBeVisible()
    await expect(again.getByRole("list", { name: "Projects on this device" }).getByRole("link", { name: "Rock pools" })).toBeVisible()
    await again.getByRole("link", { name: "Rock pools" }).click()
    await expect(again.locator(".cm-content")).toContainText("Written with no network.")

    // Meanwhile nothing reached the server. Then the network returns.
    await world.server.start()
    expect(await world.serverText(ada, project)).toBe(FILES[0]!.text)
    await ada.context.setOffline(false)
    await again.evaluate(() => window.dispatchEvent(new Event("online")))
    await expect(saveState(again)).toHaveText("Saved", { timeout: 45_000 })
    const text = await world.serverText(ada, project)
    expect(text).toContain("Written with no network.")
    expect(text).toContain("And more after the reload.")
  })

  test("offline edits and edits made by someone else meanwhile both survive; neither overwrites the other", async ({ world }) => {
    const ada = await world.admin()
    const ben = await world.person(ada, "Ben Editor", "ben@example.org")
    const project = await world.project(ada, "Rock pools", FILES)
    await world.addMember(ada, project, ben, "editor")
    const adaPage = await ada.context.newPage()
    // Ada's socket can be cut off while the server keeps running for Ben.
    let online = true
    const sockets: { close(options: { code: number }): Promise<void> }[] = []
    await adaPage.routeWebSocket(/\/sync\//, (ws) => {
      if (online) ws.connectToServer()
      sockets.push(ws)
    })
    await adaPage.goto(`${world.base}/p/${project.id}`)
    await expect(saveState(adaPage)).toHaveText("Saved")
    online = false
    for (const ws of sockets) await ws.close({ code: 4002 })
    await expect(saveState(adaPage)).toHaveText(/The server is busy|Connecting|Offline/)

    // Ada edits the first paragraph offline; Ben edits the same paragraph and adds a line, online.
    await adaPage.locator(".cm-content").click()
    await adaPage.keyboard.press("ControlOrMeta+Home")
    await adaPage.keyboard.press("End")
    await adaPage.keyboard.type(" of the north")
    const benPage = await world.open(ben, project)
    await typeAtEnd(benPage, "Ben's line, written while Ada was away.\n")
    await benPage.keyboard.press("ControlOrMeta+Home")
    await benPage.keyboard.press("ArrowDown")
    await benPage.keyboard.press("ArrowDown")
    await benPage.keyboard.type("Often: ")
    await expect(saveState(benPage)).toHaveText("Saved")

    // Ada reloads while cut off: her edit is on the device, Ben's text has not arrived.
    await adaPage.reload()
    await expect(adaPage.locator(".cm-content")).toContainText("= Rock pools of the north")
    expect(await editorText(adaPage)).not.toContain("Ben's line")

    online = true
    for (const ws of sockets) await ws.close({ code: 4002 }).catch(() => {})
    await expect(saveState(adaPage)).toHaveText("Saved", { timeout: 45_000 })
    const expected = "= Rock pools of the north\n\nOften: The tide turns twice a day.\nBen's line, written while Ada was away.\n"
    await expect.poll(() => world.serverText(ada, project)).toBe(expected)
    await expect.poll(() => editorText(adaPage)).toBe(expected)
    await expect.poll(() => editorText(benPage)).toBe(expected)
  })

  test("the only request that carries document text is the sync socket", async ({ world }) => {
    // Issue 76 was a save request retried after a conflict. No such request exists: this test watches every
    // request the page makes while it edits, reconnects and merges, and finds none that writes a file.
    const ada = await world.admin()
    const project = await world.project(ada, "Rock pools", FILES)
    const page = await ada.context.newPage()
    const writes: string[] = []
    page.on("request", (request) => {
      if (request.method() !== "GET") writes.push(`${request.method()} ${new URL(request.url()).pathname}`)
    })
    await page.goto(`${world.base}/p/${project.id}`)
    await typeAtEnd(page, "Typed online.")
    await expect(saveState(page)).toHaveText("Saved")
    await world.server.stop()
    await page.keyboard.type(" Typed while it was away.")
    await world.server.start()
    await expect(saveState(page)).toHaveText("Saved", { timeout: 45_000 })
    expect(await world.serverText(ada, project)).toContain("Typed online. Typed while it was away.")
    expect(writes).toEqual([])
    // And the server has no route that writes a file's text: only assets are posted.
    const res = await ada.request.fetch(`${world.base}/api/projects/${project.id}/files`, { method: "PATCH", headers: { origin: world.base }, data: {} })
    expect(res.status()).toBe(405)
  })

  test("unsent text belongs to the account: another person on the same browser does not see it", async ({ world }) => {
    const ada = await world.admin()
    const ben = await world.person(ada, "Ben Editor", "ben@example.org")
    const project = await world.project(ada, "Rock pools", FILES)
    await world.addMember(ada, project, ben, "editor")
    const page = await ada.context.newPage()
    let online = true
    const sockets: { close(options: { code: number }): Promise<void> }[] = []
    await page.routeWebSocket(/\/sync\//, (ws) => {
      if (online) ws.connectToServer()
      sockets.push(ws)
    })
    await page.goto(`${world.base}/p/${project.id}`)
    await expect(saveState(page)).toHaveText("Saved")
    online = false
    for (const ws of sockets) await ws.close({ code: 4002 })
    await typeAtEnd(page, "Ada's private draft.")
    await expect(page.locator(".cm-content")).toContainText("Ada's private draft.")
    await page.waitForTimeout(300)

    // Ada signs out; Ben signs in on the same browser and opens the same project, still cut off.
    await page.goto(`${world.base}/account`)
    await page.getByRole("button", { name: "Sign out", exact: true }).click()
    await page.getByLabel("Email").fill(ben.email)
    await page.getByLabel("Password").fill(PASSWORD)
    await page.keyboard.press("Enter")
    await expect(page.getByRole("heading", { name: "Account" })).toBeVisible()
    await page.goto(`${world.base}/p/${project.id}`)
    // Ben has no copy on this device, so nothing opens until the server answers.
    await expect(page.getByText(/Opening the project…|This device holds no copy of this project/)).toBeVisible({ timeout: 20_000 })
    await expect(page.locator(".cm-content")).toHaveCount(0)
    online = true
    for (const ws of sockets) await ws.close({ code: 4002 }).catch(() => {})
    await expect(page.locator(".cm-content")).toContainText("The tide turns twice a day.", { timeout: 45_000 })
    expect(await editorText(page)).not.toContain("Ada's private draft.")

    // Ada signs in again: her draft is there and goes out.
    await page.goto(`${world.base}/account`)
    await page.getByRole("button", { name: "Sign out", exact: true }).click()
    await page.getByLabel("Email").fill(ada.email)
    await page.getByLabel("Password").fill(PASSWORD)
    await page.keyboard.press("Enter")
    await expect(page.getByRole("heading", { name: "Account" })).toBeVisible()
    await page.goto(`${world.base}/p/${project.id}`)
    await expect(page.locator(".cm-content")).toContainText("Ada's private draft.")
    await expect(saveState(page)).toHaveText("Saved", { timeout: 45_000 })
    expect(await world.serverText(ada, project)).toContain("Ada's private draft.")
  })

  test("when the server does not answer at start, the app says so, retries by itself, and goes on", async ({ world }) => {
    const page = await (await world.context()).newPage()
    await page.goto(world.base)
    await expect(page.getByRole("heading", { name: "Set up Nisaba" })).toBeVisible()
    await page.evaluate(() => navigator.serviceWorker.ready)
    await page.reload()
    await world.server.kill()
    await page.reload()
    await expect(page.getByRole("heading", { name: "The server did not answer" })).toBeVisible()
    await expect(page.getByRole("alert")).toContainText("The server could not be reached")
    await world.server.start()
    await expect(page.getByRole("heading", { name: "Set up Nisaba" })).toBeVisible({ timeout: 15_000 })
  })

  test("the banner of the workspace offers a retry while the server is away", async ({ world }) => {
    const ada = await world.admin()
    const project = await world.project(ada, "Rock pools", FILES)
    const page = await world.open(ada, project)
    await expect(saveState(page)).toHaveText("Saved")
    await world.server.kill()
    const tryNow = banner(page).getByRole("button", { name: "Try now" })
    await expect(tryNow).toBeVisible({ timeout: 20_000 })
    await world.server.start()
    // The backoff timer may already have reconnected while the server started.
    if (await tryNow.isVisible()) {
      await tryNow.click({ timeout: 5_000 }).catch(() => {})
    }
    await expect(saveState(page)).toHaveText("Saved")
  })
})
