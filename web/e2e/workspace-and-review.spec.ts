import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test, expect, button, radio, papers, first, history, comment, type ProjectInfo } from "./harness"

test("navigate papers, edit, format and suggest", async ({ world }) => {
  const owner = await world.admin()
  const p = await world.open(owner, await world.project(owner, "Papers", papers, first))
  const source = p.locator(".cm-content")
  await expect(source).toContainText("Charts overlap")
  const rows = p.getByRole("treeitem")
  await rows.first().press("ArrowDown")
  await expect(rows.nth(1)).toBeFocused()
  for (const [key, name] of [
    ["3", "Focus"],
    ["2", "Review"],
    ["1", "Write"],
  ] as const) {
    await p.keyboard.press("Alt+Shift+" + key)
    await expect(radio(p, name)).toBeChecked()
  }
  await button(p, "Source").click()
  await expect(source).toBeHidden()
  await button(p, "Source").click()
  await button(p, /^Aa,/).click()
  await button(p, "Larger, source text size").click()
  await p.getByText("Wrap long lines", { exact: true }).click()
  await p.keyboard.press("Escape")
  await p.locator(".page-text").first().waitFor()
  await source.locator(".cm-line").filter({ hasText: "Charts overlap" }).click()
  await expect(p.locator("[data-kind=linked]").first()).toBeVisible()
  await p.locator(".page-text span").filter({ hasText: "atlas" }).first().click()
  await expect(source.locator(".cm-linked-line")).toContainText("Jet sheaf atlas")
  await source.press("Control+End")
  await p.keyboard.insertText("\n\n#let  count=42")
  await button(p, "Format").click()
  await expect(source).toContainText("#let count = 42")
  await source.press("Control+End")
  await p.keyboard.insertText("\n\nSee @at")
  await source.press("Control+Space")
  await p.getByRole("option", { name: /atlas/ }).first().click()
  await expect(source.locator(".cm-line").filter({ hasText: "See @atlas" })).toHaveCount(2)
  await radio(p, "Text").click()
  for (const [label, title] of [
    ["02-spatial-jit-km", "Spatial JIT"],
    ["01-jet-sheaf-atlas", "Jet sheaf atlas"],
  ] as const) {
    await button(p, /choose the manuscript to typeset/).click()
    await p
      .getByRole("option", { name: new RegExp(label) })
      .first()
      .click()
    await expect(p.getByRole("document", { name: "The paper as text" }).getByRole("heading", { name: title })).toBeVisible()
  }
  await expect(source).toContainText("#let count = 42")
  await radio(p, "Suggesting").click()
  await source.press("Control+End")
  await source.press("Shift+ArrowLeft")
  await p.keyboard.insertText("replacement")
  await expect(source.locator(".cm-sug-ins").first()).toBeVisible()
  await expect(source.locator(".cm-sug-del").first()).toBeVisible()
})

test("semantic reading, keyboard annotation, source and PDF exports", async ({ world }) => {
  test.setTimeout(120000)
  const owner = await world.admin()
  const p = await world.open(owner, await world.project(owner, "Papers", papers, first))
  await radio(p, "Review").click()
  await comment(p)
  const paper = p.getByRole("document", { name: "The paper as text" })
  await expect(paper.locator("h2").first()).toHaveText("Jet sheaf atlas")
  await expect(paper.getByRole("group", { name: /Equation: x/ })).toBeVisible()
  await expect(paper).toContainText("Theorem. The atlas is compatible. See [1].")
  await p.getByText("Check the transition maps", { exact: true }).first().click()
  await button(p, "Show source").click()
  await expect(p.locator(".cm-linked")).toContainText("Charts overlap")
  await button(p, "Return to passage").click()
  await radio(p, "Pages").click()
  await expect(p.locator("[data-kind=comment]").first()).toBeAttached()
  for (const [label, action] of [
    ["PDF", "Export PDF"],
    ["PDF with comments", "Export PDF with comments"],
    ["Reviewed PDF", "Export reviewed PDF"],
    ["Project archive", "Export project archive"],
  ] as const) {
    await button(p, "Export").click()
    await p.getByText(label, { exact: true }).click()
    const download = p.waitForEvent("download", { timeout: 30000 })
    await button(p, action).click()
    const bytes = readFileSync(await (await download).path())
    expect(bytes.length).toBeGreaterThan(500)
    expect(bytes.subarray(0, 4).toString()).toBe(label === "Project archive" ? "PK\x03\x04" : "%PDF")
    if (label === "Project archive") expect(bytes.includes(Buffer.from("PK\x05\x06"))).toBe(true)
    else expect(bytes.subarray(-128).toString()).toContain("%%EOF")
    if (label === "PDF with comments") expect(bytes.toString("latin1")).toContain("/Annots")
  }
})

test("version diff and restore", async ({ world }) => {
  const owner = await world.admin()
  const project = await world.project(owner, "Draft", [{ path: "main.typ", text: "Original" }])
  const p = await world.open(owner, project)
  await history(p)
  await button(p, "Name this version").click()
  await p.getByLabel("Name", { exact: true }).fill("Baseline")
  await button(p, "Save version").click()
  await button(p, /Baseline/).waitFor()
  await p.keyboard.press("Escape")
  await expect(p.getByRole("dialog")).toHaveCount(0)
  await p.locator(".cm-content").click()
  await p.locator(".cm-content").press("Control+End")
  await p.keyboard.insertText(" revised")
  await expect.poll(() => world.serverText(owner, project)).toBe("Original revised")
  await history(p)
  await button(p, /Baseline/).click()
  await expect(p.getByRole("dialog")).toContainText("revised")
  await button(p, "Restore this version").click()
  await p.getByRole("alertdialog").getByRole("button", { name: "Restore this version" }).click()
  await expect.poll(() => world.serverText(owner, project)).toBe("Original")
})

test("disk changes preserve an anchored comment", async ({ world }) => {
  const owner = await world.admin()
  const project = await world.api<ProjectInfo>(owner, "POST", "/api/projects", {
    name: "Papers",
    files: papers,
    entrypoint: first,
    disk_path: "papers",
  })
  const p = await world.open(owner, project)
  await radio(p, "Review").click()
  await comment(p)
  const file = join(world.server.data, "papers", first)
  writeFileSync(file, "// disk revision\n" + readFileSync(file, "utf8"))
  await button(p, "Project menu").click()
  await p.getByRole("menuitem", { name: "Reconcile from disk" }).click()
  await radio(p, "Disk").click()
  await button(p, "Apply changes").click()
  await expect.poll(() => world.serverText(owner, project, first)).toContain("disk revision")
  await p.reload()
  await radio(p, "Review").click()
  await expect(p.getByRole("region", { name: "Notes", exact: true })).toContainText("Check the transition maps")
  await expect(p.getByText("on removed text", { exact: true })).toHaveCount(0)
  await p.getByText("Check the transition maps", { exact: true }).first().click()
  await button(p, "Show source").click()
  await expect(p.locator(".cm-linked")).toContainText("Charts overlap")
})
