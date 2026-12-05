/**
 * Every connection state, driven from the server side: the server is
 * stopped, killed and started again; a role changes; a member is removed; a
 * session ends. Two states cannot be reached by an action on the server
 * alone and hold the socket in the test instead: "connecting" (the server
 * never answers) and "the server has not confirmed" (its acknowledgements
 * are dropped on the way).
 */
import { createHash, randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import type { Page, WebSocketRoute } from "@playwright/test"
import { banner, editorText, expect, paste, saveState, test, typeAtEnd, type Person, type ProjectInfo, type World } from "./harness"

const FILES = [{ path: "main.typ", text: "= Rock pools\n\nThe tide turns twice a day.\n" }]

/** Text that does not compress, in lines of 64 letters: an update that holds it is about as long as the text. */
function noise(bytes: number): string {
  return (randomBytes(Math.ceil((bytes * 3) / 4)).toString("base64").replace(/[+/=]/g, "a").match(/.{1,64}/g) ?? []).join("\n").slice(0, bytes)
}

async function scene(world: World): Promise<{ ada: Person; ben: Person; project: ProjectInfo }> {
  const ada = await world.admin()
  const ben = await world.person(ada, "Ben Editor", "ben@example.org")
  const project = await world.project(ada, "Rock pools", FILES)
  await world.addMember(ada, project, ben, "editor")
  return { ada, ben, project }
}

/** Puts the test between the page and the server's sync socket. */
interface Gate {
  /** Updates from the page do not reach the server. */
  holdUpdates: boolean
  /** Acknowledgements from the server do not reach the page. */
  dropAcks: boolean
  /** A new socket opens and the server never answers. */
  hold: boolean
  /** Ends the page's socket as a slow connection would (4002); the page connects again and sends what the server lacks. */
  cut(): void
}

async function tap(page: Page): Promise<Gate> {
  let current: WebSocketRoute | undefined
  const gate: Gate = { holdUpdates: false, dropAcks: false, hold: false, cut: () => void current?.close({ code: 4002, reason: "cut by the test" }) }
  await page.routeWebSocket(/\/sync\//, (ws: WebSocketRoute) => {
    if (gate.hold) return
    current = ws
    const server = ws.connectToServer()
    // Frame type 3 is Update, 7 and 8 are its parts, 4 is Ack.
    ws.onMessage((message) => {
      const type = (message as Buffer)[0]
      if (gate.holdUpdates && (type === 3 || type === 7 || type === 8)) return
      server.send(message)
    })
    server.onMessage((message) => {
      if (gate.dropAcks && (message as Buffer)[0] === 4) return
      ws.send(message)
    })
  })
  return gate
}

test.describe("connection states", () => {
  test("connecting: the editor opens from this device before the server answers, and typing does not wait", async ({ world }) => {
    const { ada, project } = await scene(world)
    const page = await ada.context.newPage()
    const gate = await tap(page)
    await page.goto(`${world.base}/p/${project.id}`)
    await expect(saveState(page)).toHaveText("Saved")
    gate.hold = true
    await page.reload()
    await expect(page.locator(".cm-content")).toContainText("The tide turns twice a day.")
    await expect(saveState(page)).toHaveText("Connecting…")
    await expect(saveState(page)).toHaveAttribute("data-state", "connecting")
    await typeAtEnd(page, "Typed before the server answered.")
    await expect(page.locator(".cm-content")).toContainText("Typed before the server answered.")
    await expect(saveState(page)).toHaveText("Connecting… Changes are kept on this device.")
    // The preview compiles the text on this device meanwhile.
    await expect(page.locator(".page canvas").first()).toBeVisible({ timeout: 60_000 })
    expect(await world.serverText(ada, project)).not.toContain("Typed before")
  })

  test("live: Saved appears only after the server acknowledged, and Saving while it has not", async ({ world }) => {
    const { ada, project } = await scene(world)
    const page = await ada.context.newPage()
    const gate = await tap(page)
    await page.goto(`${world.base}/p/${project.id}`)
    await expect(saveState(page)).toHaveText("Saved")
    await expect(saveState(page)).toHaveAttribute("data-tone", "ok")
    await expect(banner(page)).toHaveCount(0)
    gate.holdUpdates = true
    await typeAtEnd(page, "Not sent yet.")
    await expect(saveState(page)).toHaveText("Saving…")
    expect(await world.serverText(ada, project)).not.toContain("Not sent yet.")
    // On the next connection the client sends what the server lacks, without a queue.
    gate.holdUpdates = false
    gate.cut()
    await expect(saveState(page)).toHaveText("Saved", { timeout: 40_000 })
    expect(await world.serverText(ada, project)).toContain("Not sent yet.")
  })

  test("the server has not confirmed: after 10 s the top bar and a banner say so", async ({ world }) => {
    const { ada, project } = await scene(world)
    const page = await ada.context.newPage()
    const gate = await tap(page)
    await page.goto(`${world.base}/p/${project.id}`)
    await expect(saveState(page)).toHaveText("Saved")
    gate.dropAcks = true
    await typeAtEnd(page, "Waiting for an answer.")
    await expect(saveState(page)).toHaveText("Saving…")
    await expect(saveState(page)).toHaveText("Saving… the server has not confirmed yet", { timeout: 20_000 })
    await expect(banner(page)).toContainText("The server has not confirmed your last changes")
    await expect(banner(page)).toContainText("Your changes are kept on this device.")
    gate.dropAcks = false
    await page.keyboard.type(" Again.")
    await expect(saveState(page)).toHaveText("Saved")
    await expect(banner(page)).toHaveCount(0)
  })

  test("server stopping (1012): says the server is restarting, keeps edits, and saves them when it is back", async ({ world }) => {
    const { ada, project } = await scene(world)
    const page = await world.open(ada, project)
    await expect(saveState(page)).toHaveText("Saved")
    await world.server.stop()
    await expect(saveState(page)).toHaveText("The server is restarting. Everything is saved.")
    await expect(saveState(page)).toHaveAttribute("data-state", "restarting")
    await expect(banner(page)).toContainText("The server is restarting. Editing and the preview continue.")
    await expect(banner(page)).toContainText(/Trying again (in \d+ s|now)\./)
    await typeAtEnd(page, "Written while the server was down.")
    await expect(saveState(page)).toHaveText("The server is restarting. Changes are kept on this device.")
    await expect(saveState(page)).toHaveAttribute("data-tone", "warn")
    await world.server.start()
    await banner(page)
      .getByRole("button", { name: "Try now" })
      .click({ timeout: 3_000 })
      .catch(() => {})
    await expect(saveState(page)).toHaveText("Saved")
    await expect(banner(page)).toHaveCount(0)
    expect(await world.serverText(ada, project)).toContain("Written while the server was down.")
  })

  test("network loss: says offline, explains after 10 s, and reconnects by itself", async ({ world }) => {
    const { ada, project } = await scene(world)
    const page = await world.open(ada, project)
    await expect(saveState(page)).toHaveText("Saved")
    await world.server.kill()
    await expect(saveState(page)).toHaveText("Offline. Everything is saved.")
    await expect(banner(page)).toHaveCount(0)
    await typeAtEnd(page, "Written offline.")
    await expect(saveState(page)).toHaveText("Offline. Changes are kept on this device.")
    await expect(banner(page)).toContainText("The server cannot be reached. Editing and the preview continue", { timeout: 20_000 })
    await expect(banner(page)).toHaveAttribute("role", "status")
    await world.server.start()
    // No click: the backoff brings it back.
    await expect(saveState(page)).toHaveText("Saved", { timeout: 45_000 })
    expect(await world.serverText(ada, project)).toContain("Written offline.")
  })

  test("read-only after 4003: the role is reloaded, unsent text is kept and offered, and writing returns with the role", async ({ world }) => {
    const { ada, ben, project } = await scene(world)
    const page = await ben.context.newPage()
    const gate = await tap(page)
    await page.goto(`${world.base}/p/${project.id}`)
    await expect(saveState(page)).toHaveText("Saved")
    await expect(page.locator(".statusbar")).toContainText("Editor")
    gate.holdUpdates = true
    await typeAtEnd(page, "Ben's unsent line.")
    await expect(saveState(page)).toHaveText("Saving…")

    await world.api(ada, "PATCH", `/api/projects/${project.id}/members/${ben.id}`, { role: "viewer" })
    await expect(saveState(page)).toHaveText("Read-only")
    await expect(saveState(page)).toHaveAttribute("data-state", "demoted")
    await expect(banner(page)).toContainText("Your role changed and you can no longer edit this project.")
    await expect(banner(page)).toContainText("kept on this device and were not sent")
    await expect(banner(page)).toHaveAttribute("role", "alert")
    // The role was asked again from the server.
    await expect(page.locator(".statusbar")).toContainText("Viewer")
    await expect(page.getByRole("button", { name: "New file" })).toHaveCount(0)
    const before = await editorText(page)
    expect(before).toContain("Ben's unsent line.")
    await page.locator(".cm-content").click()
    await page.keyboard.type("more")
    expect(await editorText(page)).toBe(before)
    expect(await world.serverText(ada, project)).not.toContain("Ben's unsent line.")

    // The banner offers the text as a file.
    const downloading = page.waitForEvent("download")
    await banner(page).getByRole("button", { name: "Download my copy of this file" }).click()
    const download = await downloading
    expect(download.suggestedFilename()).toBe("main.typ")
    expect(readFileSync(await download.path(), "utf8")).toContain("Ben's unsent line.")

    // Other people's text still arrives while reading.
    const adaPage = await world.open(ada, project)
    await typeAtEnd(adaPage, "\nAda goes on.")
    await expect(page.locator(".cm-content")).toContainText("Ada goes on.")

    // The role comes back: the page notices, writes again, and sends what it kept.
    gate.holdUpdates = false
    await world.api(ada, "PATCH", `/api/projects/${project.id}/members/${ben.id}`, { role: "editor" })
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")))
    await expect(saveState(page)).toHaveText("Saved")
    await expect(banner(page)).toHaveCount(0)
    await expect(page.locator(".statusbar")).toContainText("Editor")
    const text = await world.serverText(ada, project)
    expect(text).toContain("Ben's unsent line.")
    expect(text).toContain("Ada goes on.")
  })

  test("signed out after 4401: says so with the server's reason, keeps unsent text, and sends it after sign-in", async ({ world }) => {
    const { ada, ben, project } = await scene(world)
    const page = await ben.context.newPage()
    const gate = await tap(page)
    await page.goto(`${world.base}/p/${project.id}`)
    await expect(saveState(page)).toHaveText("Saved")
    gate.holdUpdates = true
    await typeAtEnd(page, "Typed just before the sign-out.")
    await expect(saveState(page)).toHaveText("Saving…")

    // Ben signs out everywhere on another device.
    const other = await world.signIn(ben.email)
    await other.request.post(`${world.base}/api/logout-everywhere`, { headers: { origin: world.base } })
    await expect(saveState(page)).toHaveText("Signed out")
    await expect(banner(page)).toContainText("You are signed out. The server says: signed out everywhere.")
    await expect(banner(page)).toContainText("Your changes are kept on this device. They are sent after you sign in.")
    await expect(banner(page)).toHaveAttribute("role", "alert")
    // The text stays on screen.
    await expect(page.locator(".cm-content")).toContainText("Typed just before the sign-out.")

    gate.holdUpdates = false
    await banner(page).getByRole("button", { name: "Sign in" }).click()
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible()
    await page.getByLabel("Email").fill(ben.email)
    await page.getByLabel("Password").fill("correct horse battery")
    await page.keyboard.press("Enter")
    // The same project opens again, from this device, and the kept text goes out.
    await expect(page.locator(".cm-content")).toContainText("Typed just before the sign-out.")
    await expect(saveState(page)).toHaveText("Saved")
    expect(await world.serverText(ada, project)).toContain("Typed just before the sign-out.")
  })

  test("signed out after 4401: an expired session closes within a minute and says it expired", async ({ world }) => {
    test.setTimeout(150_000)
    const { ben, project } = await scene(world)
    // A session of Ben that reaches its 90-day end in 30 s, written the way the server stores one: by the SHA-256
    // of its token. Renewal cannot move it past that end.
    const token = "a-session-that-ends-soon"
    const hash = createHash("sha256").update(token).digest("hex")
    const end = Math.floor(Date.now() / 1000) + 30
    world.server.sql(`INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (x'${hash}', '${ben.id}', ${end - 90 * 86_400}, ${end})`)
    await ben.context.clearCookies()
    await ben.context.addCookies([{ name: "nisaba_session", value: token, url: world.base }])
    const page = await world.open(ben, project)
    await expect(saveState(page)).toHaveText("Saved")
    await expect(saveState(page)).toHaveText("Signed out", { timeout: 100_000 })
    await expect(banner(page)).toContainText("your session expired; sign in again")
    await page.reload()
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible()
  })

  test("removed from the project after 4004: says no access with the reason and stops", async ({ world }) => {
    const { ada, ben, project } = await scene(world)
    const page = await world.open(ben, project)
    await expect(saveState(page)).toHaveText("Saved")
    await world.api(ada, "DELETE", `/api/projects/${project.id}/members/${ben.id}`)
    await expect(saveState(page)).toHaveText("No access")
    await expect(banner(page)).toContainText("You no longer have access to this project. The server says: you are no longer a member of this project.")
    const before = await editorText(page)
    await page.locator(".cm-content").click()
    await page.keyboard.type("more")
    expect(await editorText(page)).toBe(before)
    // It does not try again.
    await page.waitForTimeout(2_000)
    await expect(saveState(page)).toHaveText("No access")
    await banner(page).getByRole("button", { name: "Back to projects" }).click()
    await expect(page.getByText("A project is a set of Typst files")).toBeVisible()
  })

  test("removed after 4004: a deleted project says it was deleted", async ({ world }) => {
    const { ada, ben, project } = await scene(world)
    const page = await world.open(ben, project)
    await expect(saveState(page)).toHaveText("Saved")
    await world.api(ada, "DELETE", `/api/projects/${project.id}`)
    await expect(saveState(page)).toHaveText("No access")
    await expect(banner(page)).toContainText("The server says: this project was deleted.")
  })

  test("try again later (1013): another update in parts holds the space; the edit waits and is saved after", async ({ world }) => {
    test.setTimeout(120_000)
    const { ada, project } = await scene(world)
    const page = await world.open(ada, project)
    await expect(saveState(page)).toHaveText("Saved")
    // Another device of Ada starts an update in parts that reserves almost all the project may hold, and sends no part.
    const holder = await (await world.signIn(ada.email)).newPage()
    await holder.goto(`${world.base}/account`)
    await holder.evaluate(
      ({ project, total }) =>
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`ws://${location.host}/sync/${project}`)
          ws.binaryType = "arraybuffer"
          ;(window as unknown as { holder: WebSocket }).holder = ws
          // Hello: protocol 2, an empty version vector.
          ws.onopen = () => ws.send(new Uint8Array([1, 2, 0, 0, 0, 0]))
          ws.onmessage = () => {
            // Only the Welcome is answered; frames that follow, such as presence, are ignored.
            ws.onmessage = null
            const begin = new Uint8Array(5)
            begin[0] = 7
            new DataView(begin.buffer).setUint32(1, total)
            ws.send(begin)
            setTimeout(resolve, 300)
          }
          ws.onclose = (e) => reject(new Error(`the holder closed with ${e.code}`))
        }),
      { project: project.id, total: (32 << 20) - (100 << 10) },
    )
    // 300 KiB would fit in the project, but not beside the reservation.
    await page.locator(".cm-content").click()
    await page.keyboard.press("ControlOrMeta+End")
    await paste(page, `\nlimpet ${noise(300 << 10)}`)
    await expect(saveState(page)).toHaveText("The server is busy. Changes are kept on this device.")
    await expect(saveState(page)).toHaveAttribute("data-state", "busy")
    await expect(banner(page)).toContainText("The server asked this page to try again later.")
    expect(await world.serverText(ada, project)).not.toContain("limpet")
    // The other update ends; the next try goes through.
    await holder.evaluate(() => ((window as unknown as { holder: WebSocket }).holder.onclose = null, (window as unknown as { holder: WebSocket }).holder.close()))
    // No click: the client tries again by itself.
    await expect(saveState(page)).toHaveText("Saved", { timeout: 60_000 })
    expect(await world.serverText(ada, project)).toContain("limpet ")
  })

  test("project full (4130): says not saved, keeps the text on the device, and does not retry", async ({ world }) => {
    test.setTimeout(300_000)
    const ada = await world.admin()
    // 30 MiB of text in a second file; the project may hold 32 MiB.
    const project = await world.project(ada, "Almost full", [
      { path: "main.typ", text: "= Almost full\n" },
      { path: "notes/long.txt", text: noise(30 << 20) },
    ])
    const page = await world.open(ada, project)
    await expect(saveState(page)).toHaveText("Saved", { timeout: 120_000 })
    // 3 MiB more does not fit.
    await page.locator(".cm-content").click()
    await page.keyboard.press("ControlOrMeta+End")
    await paste(page, `crab ${noise(3 << 20)}`)
    await expect(saveState(page)).toHaveText("Not saved: the project is full", { timeout: 60_000 })
    await expect(banner(page)).toContainText("This project reached its size limit for text and history")
    await expect(banner(page)).toContainText("Your changes are kept on this device.")
    await expect(banner(page).getByRole("button", { name: "Download my copy of this file" })).toBeVisible()
    await expect(banner(page).getByRole("button", { name: "Try now" })).toHaveCount(0)
    expect(await world.serverText(ada, project)).toBe("= Almost full\n")
    // The text is still there after a reload, from the device.
    await page.reload()
    await expect(page.locator(".cm-content")).toContainText("crab ", { timeout: 120_000 })
    await expect(saveState(page)).toHaveText("Not saved: the project is full", { timeout: 120_000 })
  })

  test("not saved on this device: without IndexedDB the page says so until the server has the change", async ({ world }) => {
    const { ada, project } = await scene(world)
    const page = await ada.context.newPage()
    await page.addInitScript(() => Object.defineProperty(window, "indexedDB", { value: undefined }))
    const gate = await tap(page)
    await page.goto(`${world.base}/p/${project.id}`)
    await expect(saveState(page)).toHaveText("Saved")
    gate.holdUpdates = true
    await typeAtEnd(page, "Only in memory.")
    await expect(saveState(page)).toHaveText("Not saved on this device")
    await expect(banner(page)).toContainText("This browser cannot store your changes")
    gate.holdUpdates = false
    gate.cut()
    await expect(saveState(page)).toHaveText("Saved", { timeout: 40_000 })
    expect(await world.serverText(ada, project)).toContain("Only in memory.")
  })
})
