import { test, expect, button, radio, papers, first } from "./harness"

test("a person connects their own agent, works with it and revokes it", async ({ world }) => {
  const owner = await world.admin()
  const project = await world.project(owner, "Atlas", papers, first)
  await world.project(owner, "Private")
  const p = await owner.context.newPage()
  await p.goto("/account")

  // A nameless agent, or one with no project chosen, is refused in place.
  await button(p, "Create agent key").click()
  await expect(p.getByText("Give the agent a name.")).toBeVisible()
  await p.getByLabel("Name of a new agent").fill("Hermit")
  await radio(p, "Only some").click()
  await button(p, "Create agent key").click()
  await expect(p.getByText("Choose at least one project.")).toBeVisible()
  await p.getByRole("checkbox", { name: "Atlas" }).check()
  await button(p, "Create agent key").click()

  const card = p.getByRole("group", { name: "Connect Hermit" })
  await expect(card).toBeFocused()
  await expect(card.locator("pre")).toContainText("claude mcp add --scope user --transport http nisaba")
  await radio(p, "Codex").click()
  await expect(card.locator("pre")).toContainText("codex mcp add nisaba --url")
  await radio(p, "Other").click()
  const [url, authorization] = (await card.locator("pre").innerText()).split("\nAuthorization: ") as [string, string]
  expect(url).toBe(`${world.base}/mcp`)
  await button(p, "Done").click()
  await expect(card).toHaveCount(0)
  const agents = p.getByRole("list", { name: "Your agents" })
  await expect(agents).toContainText("Comments and suggests. Atlas.")
  await expect(agents).toContainText("Not used yet")

  const call = async (name: string, args: unknown) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { authorization, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    })
    if (!res.ok) return res.status
    const { result } = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } }
    expect(result.isError ?? false, result.content[0]?.text).toBe(false)
    return result.content[0]!.text
  }
  expect(JSON.parse((await call("list_projects", {})) as string)).toHaveLength(1)

  // What the person selects in the editor reaches the agent, and its comment reaches the person.
  const editor = await world.open(owner, project)
  const line = editor.locator(".cm-line", { hasText: "Charts overlap." })
  await line.click()
  await editor.keyboard.press("Home")
  await editor.keyboard.press("Shift+End")
  await expect
    .poll(async () => await call("get_highlights", { project: project.id }))
    .toContain('"highlighted_text": "Charts overlap. Transitions are smooth."')
  await call("add_comment", { project: project.id, path: first, passage: "Charts overlap.", body: "How far do they overlap?" })
  await call("edit_file", {
    project: project.id,
    path: first,
    edits: [{ old_text: "Transitions are smooth.", new_text: "Transitions are analytic." }],
  })
  await expect(editor.locator(".cm-content")).toContainText("analytic")
  await radio(editor, "Review").click()
  const notes = editor.getByRole("region", { name: "Notes", exact: true })
  await expect(notes).toContainText("How far do they overlap?")
  await expect(notes).toContainText("Hermit (Ada Admin)")
  await button(editor, "Share").click()
  await expect(editor.getByRole("dialog")).toContainText("Hermit (Ada Admin)")

  await button(p, "Revoke Hermit").click()
  await button(p, "Revoke agent").click()
  await expect(agents).toHaveCount(0)
  expect(await call("list_projects", {})).toBe(401)
})

test("a person chats with their Pi beside the paper", async ({ world }) => {
  const owner = await world.admin()
  const project = await world.project(owner, "Atlas", papers, first)
  const p = await world.open(owner, project)
  await p.keyboard.press("Alt+Shift+A")
  const panel = p.getByRole("complementary", { name: "Agent" })
  await button(p, "Set up Pi").click()
  const commands = await panel.locator("pre").innerText()
  expect(commands).toContain(`curl -fsSO ${world.base}/nisaba-pi.js`)
  expect(await (await fetch(`${world.base}/nisaba-pi.js`)).text()).toContain("export default function nisaba")
  const key = /NISABA_KEY=(\S+)/.exec(commands)![1]!

  // A stand-in for Pi, which connects as the extension does.
  const heard: { type: string; text?: string; about?: { line: number; text: string } }[] = []
  const connect = async () => {
    const pi = new WebSocket(`${world.base.replace("http", "ws")}/mcp/pi`, { headers: { authorization: `Bearer ${key}` } } as unknown as string[])
    pi.onmessage = ({ data }) => heard.push(JSON.parse(String(data)))
    await new Promise((resolve, reject) => Object.assign(pi, { onopen: resolve, onerror: reject }))
    return { close: () => pi.close(), say: (frame: unknown) => pi.send(JSON.stringify(frame)) }
  }
  const pi = await connect()
  pi.say({ type: "state", busy: false, model: "Barnacle 1", messages: [] })
  const chat = p.getByRole("complementary", { name: "Pi" })
  const input = chat.getByRole("textbox", { name: "Message to Pi" })
  await expect(input).toBeFocused()
  await expect(chat).toContainText("Barnacle 1")

  // What is highlighted in the source goes along, unless the person takes it off.
  await p.locator("#source-pane .cm-line", { hasText: "Charts overlap." }).click()
  await p.keyboard.press("Home")
  await p.keyboard.press("Shift+End")
  await expect(chat).toContainText("Line 4: Charts overlap. Transitions are smooth.")
  await input.fill("Is this true?")
  await input.press("Control+Enter")
  await expect(input).toHaveValue("")
  await expect.poll(() => heard.find((f) => f.type === "prompt")).toMatchObject({
    text: "Is this true?",
    about: { line: 4, text: "Charts overlap. Transitions are smooth." },
  })
  const entry = (id: string, role: string, text: string, state = "done") => pi.say({ type: "message", message: { id, role, text, state } })
  pi.say({ type: "busy", busy: true })
  entry("1", "user", "Is this true?")
  entry("2", "tool", `read_file ${first}`, "running")
  await expect(chat).toContainText("Reads " + first)
  entry("2", "tool", `read_file ${first}`)
  // Text from a model is text, whatever it looks like.
  entry("3", "assistant", "Yes, <b>it", "running")
  pi.say({ type: "delta", id: "3", text: " is</b>." })
  await expect(chat.getByRole("list")).toContainText("Yes, <b>it is</b>.")
  await button(p, "Stop").click()
  await expect.poll(() => heard.at(-1)?.type).toBe("stop")
  pi.say({ type: "busy", busy: false })
  await expect(button(p, "Stop")).toHaveCount(0)
  await button(p, "Do not send the highlighted text").click()
  await expect(chat).not.toContainText("Line 4:")
  if (process.env.SHOTS) await p.screenshot({ path: "/tmp/nisaba-e2e-shots/agent-panel.png" })

  // A new conversation makes Pi connect again; the panel waits for it.
  await button(p, "New chat").click()
  await expect.poll(() => heard.at(-1)?.type).toBe("new")
  pi.close()
  await expect(chat).toContainText("Reconnecting…")
  const again = await connect()
  again.say({ type: "state", busy: false, model: "Barnacle 1", messages: [] })
  await expect(chat).toContainText("Ask about the paper")

  await input.press("Escape")
  await expect(chat).toHaveCount(0)
  await expect(button(p, "Agent")).toBeFocused()
  await button(p, "Agent").click()
  await expect(chat).toContainText("Ask about the paper")
  again.close()
  await expect(panel).toContainText("Set it up before?")
})
