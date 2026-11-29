import { editorText, expect, saveState, test, typeAtEnd } from "./harness"

test.describe("two people", () => {
  test("two browsers edit one file at once and end with the same text", async ({ world }) => {
    const ada = await world.admin()
    const ben = await world.person(ada, "Ben Editor", "ben@example.org")
    const project = await world.project(ada, "Rock pools", [{ path: "main.typ", text: "= Rock pools\n\nFirst line.\nSecond line.\n" }])
    await world.addMember(ada, project, ben, "editor")
    const [a, b] = await Promise.all([world.open(ada, project), world.open(ben, project)])
    await expect(saveState(a)).toHaveText("Saved")
    await expect(saveState(b)).toHaveText("Saved")

    // Each sees the other: an initial in the top bar, and a named cursor in the text.
    await a.locator(".cm-content").click()
    await b.locator(".cm-content").click()
    await expect(a.getByRole("list", { name: "Also here" }).getByRole("button", { name: /Ben Editor/ })).toContainText("BE")
    await expect(b.getByRole("list", { name: "Also here" }).getByRole("button", { name: /Ada Admin/ })).toContainText("AA")
    await expect(a.locator(".cm-remote-name")).toHaveText("Ben Editor")

    // Both type at the same time, at different places.
    await a.keyboard.press("ControlOrMeta+Home")
    await a.keyboard.press("End")
    await b.keyboard.press("ControlOrMeta+End")
    await Promise.all([a.keyboard.type(" of the north", { delay: 15 }), b.keyboard.type("Ben adds a third line.", { delay: 15 })])
    const expected = "= Rock pools of the north\n\nFirst line.\nSecond line.\nBen adds a third line."
    await expect.poll(() => editorText(a)).toBe(expected)
    await expect.poll(() => editorText(b)).toBe(expected)
    await expect(saveState(a)).toHaveText("Saved")
    await expect(saveState(b)).toHaveText("Saved")
    expect(await world.serverText(ada, project)).toBe(expected)

    // Both type into the same line at once: nothing is lost, and both end equal.
    await a.keyboard.press("ControlOrMeta+End")
    await Promise.all([a.keyboard.type(" QQQQ", { delay: 10 }), b.keyboard.type(" ZZZZ", { delay: 10 })])
    await expect.poll(async () => (await editorText(a)) === (await editorText(b))).toBe(true)
    const merged = await editorText(a)
    expect(merged.replace(/[^Q]/g, "")).toBe("QQQQ")
    expect(merged.replace(/[^Z]/g, "")).toBe("ZZZZ")
    await expect.poll(() => world.serverText(ada, project)).toBe(merged)

    // Undo takes back one's own typing and leaves the other's. A pause while typing splits it into
    // several steps, so undo is pressed until the Qs are gone; each step must leave the Zs alone.
    await expect
      .poll(async () => {
        await a.keyboard.press("ControlOrMeta+z")
        await a.waitForTimeout(200)
        expect((await editorText(a)).replace(/[^Z]/g, "")).toBe("ZZZZ")
        return (await editorText(a)).includes("Q")
      })
      .toBe(false)
    await expect.poll(async () => (await editorText(b)).includes("Q")).toBe(false)
    expect((await editorText(b)).replace(/[^Z]/g, "")).toBe("ZZZZ")
  })

  test("a file one person makes, renames or deletes changes for the other at once", async ({ world }) => {
    const ada = await world.admin()
    const ben = await world.person(ada, "Ben Editor", "ben@example.org")
    const project = await world.project(ada, "Rock pools", [{ path: "main.typ", text: "= Rock pools\n" }])
    await world.addMember(ada, project, ben, "editor")
    const [a, b] = await Promise.all([world.open(ada, project), world.open(ben, project)])
    const inB = (name: string) => b.getByRole("tree").getByRole("treeitem", { name, exact: true })
    await a.keyboard.press("Alt+n")
    await a.getByLabel("Path").fill("tides.typ")
    await a.keyboard.press("Enter")
    await a.locator(".cm-content").click()
    await a.keyboard.type("High water at noon.")
    await expect(inB("tides.typ")).toBeVisible()
    await inB("tides.typ").click()
    await expect(b.locator(".cm-content")).toContainText("High water at noon.")
    // Ada renames the file Ben has open: his editor stays on it under the new name.
    await a.getByRole("treeitem", { name: "tides.typ", exact: true }).focus()
    await a.keyboard.press("F2")
    await a.getByLabel("Path").fill("chapters/tides.typ")
    await a.keyboard.press("Enter")
    await expect(b.locator(".open-path")).toHaveText("chapters/tides.typ")
    await typeAtEnd(b, " Low water at six.")
    await expect(a.locator(".cm-content")).toContainText("Low water at six.")
    // Ada deletes it: Ben's editor moves to a file that exists.
    await a.getByRole("treeitem", { name: "tides.typ", exact: true }).focus()
    await a.keyboard.press("Delete")
    await a.getByRole("button", { name: "Delete", exact: true }).click()
    await expect(b.locator(".open-path")).toHaveText("main.typ")
    await expect(inB("tides.typ")).toHaveCount(0)
  })
})
