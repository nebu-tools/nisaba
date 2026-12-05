import { PASSWORD, expect, test } from "./harness"

test.describe("first run, sign-in and the account", () => {
  test("setup makes the administrator and shows the server's message next to the field it names", async ({ world }) => {
    const page = await (await world.context()).newPage()
    await page.goto(world.base)
    await expect(page.getByRole("heading", { name: "Set up Nisaba" })).toBeVisible()
    // This server is reachable from this machine only, so it asks for no setup code.
    await expect(page.getByLabel("Setup code")).toHaveCount(0)
    await page.getByLabel("Name").fill("Ada Admin")
    await page.getByLabel("Email").fill("ada@example.org")
    await page.getByLabel("Password").fill("short")
    await page.getByRole("button", { name: "Create the administrator account" }).click()
    // The server refuses the password; its sentence is tied to the password field.
    const password = page.getByLabel("Password")
    await expect(password).toHaveAttribute("aria-invalid", "true")
    await expect(password).toBeFocused()
    const described = await password.getAttribute("aria-describedby")
    await expect(page.locator(`#${described!.split(" ")[0]}`)).toContainText("8")
    await password.fill(PASSWORD)
    await page.getByRole("button", { name: "Create the administrator account" }).click()
    await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible()
    await expect(page.getByRole("link", { name: "Accounts" })).toBeVisible()
  })

  test("setup asks for the code when the server needs one and places a wrong code at its field", async ({ world }) => {
    // A server on a loopback address never needs a code, so the two answers that depend on one are given here.
    const page = await (await world.context()).newPage()
    await page.route("**/api/session", (route) =>
      route.fulfill({ json: { user: null, expires_at: null, setup_needed: true, setup_code_needed: true } }),
    )
    await page.route("**/api/setup", (route) =>
      route.fulfill({ status: 403, json: { code: "wrong_setup_code", message: "wrong setup code; the server printed it to its log when it started" } }),
    )
    await page.goto(world.base)
    const code = page.getByLabel("Setup code")
    await expect(code).toBeFocused()
    await code.fill("0000-0000")
    await page.getByLabel("Email").fill("ada@example.org")
    await page.getByLabel("Password").fill(PASSWORD)
    await page.keyboard.press("Enter")
    await expect(code).toHaveAttribute("aria-invalid", "true")
    await expect(page.getByRole("alert")).toContainText("wrong setup code")
    await expect(code).toBeFocused()
  })

  test("sign-in places a wrong password at the password field, slows repeated failures, and signs in", async ({ world }) => {
    const ada = await world.admin()
    const page = await (await world.context()).newPage()
    await page.goto(world.base)
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible()
    await expect(page.getByLabel("Email")).toBeFocused()
    await page.getByLabel("Email").fill(ada.email)
    for (let i = 0; i < 3; i++) {
      await page.getByLabel("Password").fill(`wrong password ${i}`)
      await page.keyboard.press("Enter")
      await expect(page.getByLabel("Password")).toHaveAttribute("aria-invalid", "true")
      await expect(page.getByRole("alert")).toBeVisible()
      await expect(page.getByRole("button", { name: "Sign in" })).toBeEnabled()
    }
    // The fourth failure in a row has to wait: the form counts the seconds and holds the button.
    // On a slow runner >1 s may elapse before the fourth try, so wait for its HTTP answer and
    // only send a fifth try (which hits the 2 s delay) if the fourth was not already 429.
    const fourth = page.waitForResponse((r) => r.url().endsWith("/api/login") && r.request().method() === "POST")
    await page.getByLabel("Password").fill("wrong again")
    await page.keyboard.press("Enter")
    if ((await fourth).status() !== 429) {
      await expect(page.getByRole("button", { name: "Sign in" })).toBeEnabled()
      await page.getByLabel("Password").fill("and again")
      await page.keyboard.press("Enter")
    }
    await expect(page.getByRole("alert")).toContainText(/You can try again in \d+ s\./)
    await expect(page.getByRole("button", { name: "Sign in" })).toBeDisabled()
    await expect(page.getByRole("button", { name: "Sign in" })).toBeEnabled({ timeout: 15_000 })
    await page.getByLabel("Password").fill(PASSWORD)
    await page.keyboard.press("Enter")
    await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible()
  })

  test("the account screen changes the name and the password and signs out", async ({ world }) => {
    const ada = await world.admin()
    const other = await world.signIn(ada.email)
    const page = await ada.context.newPage()
    await page.goto(`${world.base}/account`)
    await page.getByLabel("Display name").fill("Ada Lovelace")
    await page.getByRole("button", { name: "Save name" }).click()
    await expect(page.getByText("Name saved.")).toBeVisible()
    await expect(page.getByRole("button", { name: "Account of Ada Lovelace" })).toBeVisible()

    // A wrong current password is shown at that field.
    await page.getByLabel("Current password").fill("not my password")
    await page.getByLabel("New password").fill("a new long password")
    await page.getByRole("button", { name: "Change password" }).click()
    await expect(page.getByLabel("Current password")).toHaveAttribute("aria-invalid", "true")
    // A new password that is too short is shown at the new password.
    await page.getByLabel("Current password").fill(PASSWORD)
    await page.getByLabel("New password").fill("short")
    await page.getByRole("button", { name: "Change password" }).click()
    await expect(page.getByLabel("New password")).toHaveAttribute("aria-invalid", "true")
    await page.getByLabel("New password").fill("a new long password")
    await page.getByRole("button", { name: "Change password" }).click()
    await expect(page.getByText("Password changed.")).toBeVisible()
    // The other device is signed out; this one is not.
    expect((await (await other.request.get(`${world.base}/api/session`)).json()).user).toBeNull()
    expect((await (await ada.request.get(`${world.base}/api/session`)).json()).user.name).toBe("Ada Lovelace")

    await page.getByRole("button", { name: "Sign out", exact: true }).click()
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible()
    // The address stays, so signing in returns to the same screen.
    await page.getByLabel("Email").fill(ada.email)
    await page.getByLabel("Password").fill("a new long password")
    await page.keyboard.press("Enter")
    await expect(page.getByRole("heading", { name: "Account" })).toBeVisible()
  })

  test("signing out on every device ends the other sessions too", async ({ world }) => {
    const ada = await world.admin()
    const other = await world.signIn(ada.email)
    const page = await ada.context.newPage()
    await page.goto(`${world.base}/account`)
    await page.getByRole("button", { name: "Sign out on every device" }).click()
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible()
    expect((await (await other.request.get(`${world.base}/api/session`)).json()).user).toBeNull()
  })

  test("the theme follows the system and can be switched and kept", async ({ world }) => {
    const ada = await world.admin()
    const page = await ada.context.newPage()
    await page.emulateMedia({ colorScheme: "light" })
    await page.goto(`${world.base}/account`)
    await expect(page.getByRole("heading", { name: "Account" })).toBeVisible()
    const background = (): Promise<string> => page.evaluate(() => getComputedStyle(document.body).backgroundColor)
    const light = await background()
    await page.emulateMedia({ colorScheme: "dark" })
    await expect.poll(background).not.toBe(light)
    const dark = await background()
    await page.getByRole("radio", { name: "Dark" }).check()
    expect(await background()).toBe(dark)
    await page.reload()
    await expect(page.getByRole("radio", { name: "Dark" })).toBeChecked()
    expect(await background()).toBe(dark)
    await page.getByRole("button", { name: "Use the light theme" }).click()
    expect(await background()).toBe(light)
    await page.getByRole("radio", { name: "Follow the system" }).check()
    await page.emulateMedia({ colorScheme: "dark" })
    expect(await background()).toBe(dark)
  })
})

test.describe("the administrator's account screen", () => {
  test("makes an account, shows a taken email at the email field, and deletes an account", async ({ world }) => {
    const ada = await world.admin()
    const page = await ada.context.newPage()
    await page.goto(`${world.base}/admin`)
    await expect(page.getByRole("list", { name: "Accounts" }).getByRole("listitem")).toHaveCount(1)
    await page.getByLabel("Name").fill("Ben Editor")
    await page.getByLabel("Email").fill("ben@example.org")
    await page.getByLabel("First password").fill(PASSWORD)
    await page.getByRole("button", { name: "Create account" }).click()
    await expect(page.getByText("Account for ben@example.org created.")).toBeVisible()
    await expect(page.getByRole("list", { name: "Accounts" }).getByRole("listitem")).toHaveCount(2)

    await page.getByLabel("Email").fill("ben@example.org")
    await page.getByLabel("First password").fill(PASSWORD)
    await page.getByRole("button", { name: "Create account" }).click()
    await expect(page.getByLabel("Email")).toHaveAttribute("aria-invalid", "true")

    // Ben signs in with the first password.
    const ben = await world.signIn("ben@example.org")
    const benPage = await ben.newPage()
    await benPage.goto(`${world.base}/admin`)
    await expect(benPage.getByText("Only an administrator of this server sees the accounts.")).toBeVisible()
    await expect(benPage.getByRole("link", { name: "Accounts" })).toHaveCount(0)

    // An account that is the only owner of a project cannot be deleted; the server says what to do.
    const made = await ben.request.post(`${world.base}/api/projects`, { headers: { origin: world.base }, data: { name: "Ben's notes" } })
    expect(made.status()).toBe(201)
    await page.getByRole("button", { name: "Delete Ben Editor" }).click()
    await page.getByRole("button", { name: "Delete account" }).click()
    await expect(page.getByRole("dialog").getByRole("alert")).toContainText("owner")
    await page.getByRole("button", { name: "Cancel" }).click()
    await ben.request.delete(`${world.base}/api/projects/${(await made.json()).id}`, { headers: { origin: world.base } })
    await page.getByRole("button", { name: "Delete Ben Editor" }).click()
    await page.getByRole("button", { name: "Delete account" }).click()
    await expect(page.getByRole("list", { name: "Accounts" }).getByRole("listitem")).toHaveCount(1)
    // The administrator cannot delete their own account from the list.
    await expect(page.getByRole("button", { name: "Delete Ada Admin" })).toBeDisabled()
  })
})
