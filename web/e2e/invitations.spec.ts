/**
 * End-to-end test for N8: invitations, password-reset links, and accessibility.
 *
 * Owner creates an invite link -> new person opens `/invite/{token}` ->
 * registers & joins project -> admin generates a password-reset link ->
 * user resets password via `/reset/{token}` -> signs in with the new password.
 */
import AxeBuilder from "@axe-core/playwright"
import type { Page } from "@playwright/test"
import { PASSWORD, expect, test } from "./harness"

async function checkAxe(page: Page, what: string): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"])
    .analyze()
  const found = results.violations.map(
    (v) => `${v.id}: ${v.help} — ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`,
  )
  expect(found, what).toEqual([])
}

test.describe("invitations and password-reset links", () => {
  test("owner invites a new person, admin issues a reset link, and the person resets their password", async ({ world }) => {
    const owner = await world.admin()
    await world.project(owner, "Tide Notes")

    // 1. Owner opens Members dialog and creates an invite link.
    const ownerPage = await owner.context.newPage()
    await ownerPage.goto(world.base)
    await expect(ownerPage.getByRole("link", { name: "Tide Notes" })).toBeVisible()
    await ownerPage.getByRole("button", { name: "Actions for Tide Notes" }).click()
    await ownerPage.getByRole("menuitem", { name: "Members" }).click()
    await expect(ownerPage.getByRole("dialog")).toBeVisible()

    await ownerPage.getByRole("button", { name: "Create invite link" }).click()
    const inviteInput = ownerPage.getByLabel("Invitation URL")
    await expect(inviteInput).toBeVisible()
    const inviteUrl = await inviteInput.inputValue()
    expect(inviteUrl).toContain("/invite/")
    await checkAxe(ownerPage, "members dialog with invite link")

    // 2. New person opens the invite link in a fresh browser context, registers, and joins.
    const inviteeCtx = await world.context()
    const inviteePage = await inviteeCtx.newPage()
    await inviteePage.goto(inviteUrl)
    await expect(inviteePage.getByRole("heading", { name: "Join Tide Notes" })).toBeVisible()
    await checkAxe(inviteePage, "invite screen (signed out)")

    await inviteePage.getByLabel("Name").fill("Clara Invitee")
    await inviteePage.getByLabel("Email").fill("clara@example.org")
    await inviteePage.getByLabel("Password").fill(PASSWORD)
    await inviteePage.getByRole("button", { name: "Create account and join" }).click()

    // Lands in the workspace of Tide Notes.
    await expect(inviteePage).toHaveURL(/\/p\//)
    await expect(inviteePage.getByRole("heading", { name: "Tide Notes" })).toBeVisible()

    // 3. Admin opens Administration, checks OIDC section, and generates a password-reset link for Clara.
    await ownerPage.goto(`${world.base}/admin`)
    await expect(ownerPage.getByRole("heading", { name: "Administration" })).toBeVisible()
    await expect(ownerPage.getByRole("heading", { name: "Single sign-on (OIDC)" })).toBeVisible()
    await checkAxe(ownerPage, "admin screen with OIDC and reset links")

    await ownerPage.getByRole("button", { name: "Reset link for Clara Invitee" }).click()
    const resetInput = ownerPage.getByLabel("Password-reset URL")
    await expect(resetInput).toBeVisible()
    const resetUrl = await resetInput.inputValue()
    expect(resetUrl).toContain("/reset/")
    await checkAxe(ownerPage, "password-reset link dialog")

    // 4. Clara opens the reset link in a fresh browser context and sets a new password.
    const resetCtx = await world.context()
    const resetPage = await resetCtx.newPage()
    await resetPage.goto(resetUrl)
    await expect(resetPage.getByRole("heading", { name: "Set a new password" })).toBeVisible()
    await expect(resetPage.getByText("Clara Invitee")).toBeVisible()
    await checkAxe(resetPage, "password-reset screen")

    const newPassword = "new barnacle tide passphrase"
    await resetPage.getByLabel("New password").fill(newPassword)
    await resetPage.getByLabel("Confirm password").fill(newPassword)
    await resetPage.getByRole("button", { name: "Set password and sign in" }).click()

    // Lands signed in on Projects and sees Tide Notes.
    await expect(resetPage.getByRole("heading", { name: "Projects" })).toBeVisible()
    await expect(resetPage.getByRole("link", { name: "Tide Notes" })).toBeVisible()

    // 5. Sign out and sign back in with the new password.
    await resetPage.goto(`${world.base}/account`)
    await resetPage.getByRole("button", { name: "Sign out", exact: true }).click()
    await expect(resetPage.getByRole("heading", { name: "Sign in" })).toBeVisible()
    await resetPage.getByLabel("Email").fill("clara@example.org")
    await resetPage.getByLabel("Password").fill(newPassword)
    await resetPage.keyboard.press("Enter")
    await expect(resetPage.getByRole("heading", { name: "Account" })).toBeVisible()
  })
})
