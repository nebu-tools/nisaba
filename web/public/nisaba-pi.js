/**
 * Nisaba for Pi: puts the Pi on this computer in the agent panel of Nisaba.
 *
 *   export NISABA_KEY=nisaba_...
 *   pi -ne -nbt -nc -ns -np --no-mcp -e ./nisaba-pi.js --nisaba https://nisaba.example.org
 *
 * Pi connects out to that server with an agent key. What you write in the
 * panel becomes a message here, and the answer goes back. The login of your
 * model provider stays in Pi; the server never sees it.
 *
 * While this is loaded, Pi can use the tools of Nisaba and no others: no
 * shell, no files of this computer. The flags above keep the rest from
 * loading, and the `tool_call` handler below refuses it if it loads anyway.
 */

/** Of the conversation, the panel gets the newest part, up to this. */
const KEEP_ENTRIES = 200
const KEEP_CHARS = 200_000
/** The server closes the connection over 1 MiB, so no one entry comes near. */
const ENTRY_CHARS = 60_000
const SILENCE_MS = 60_000
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000]
const REPLACED = 4409

const textOf = (content) =>
  typeof content === "string"
    ? content
    : content
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join("")

/** Text others wrote, as one quoted string that cannot end the block it stands in. */
const quoted = (text) => JSON.stringify(text).replaceAll("<", "\\u003c")

/** What the model gets for a message from the panel. Names and passages are quoted: others wrote them. */
export function compose({ text, project, project_name, path, about }) {
  const lines = [`Project: ${quoted(project_name)}, id ${project}.`]
  if (path) lines.push(`Open file: ${quoted(path)}.`)
  if (about) lines.push(`Highlighted in ${quoted(about.path)}, from line ${about.line}: ${quoted(about.text)}`)
  return `<nisaba_panel>\n${lines.join("\n")}\n</nisaba_panel>\n\n${text}`
}

export default function nisaba(pi) {
  pi.registerFlag("nisaba", { type: "string", description: "Address of the Nisaba server whose agent panel this Pi answers" })

  let base = ""
  let key = ""
  let guide = ""
  let ctx
  let socket
  let retries = 0
  let timer
  let silence
  let over = false
  const tools = new Set()

  // ---- The conversation, as the panel shows it

  let entries = []
  let made = 0
  /** Messages from the panel that wait for Pi to be idle. */
  let waiting = []
  /** The panel's message that Pi was given last: what the model gets, and what the person wrote. */
  let given
  let answer
  let failure

  const send = (frame) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame))
  }
  const cut = (text) => (text.length > ENTRY_CHARS ? `${text.slice(0, ENTRY_CHARS)}\n(cut here; the rest is in Pi)` : text)
  const put = (entry) => {
    entry.text = cut(entry.text)
    if (!entries.includes(entry)) entries.push(entry)
    let chars = 0
    const from = entries.findLastIndex((e, i) => i < entries.length - KEEP_ENTRIES || (chars += e.text.length) > KEEP_CHARS)
    if (from >= 0) entries = entries.slice(from + 1)
    send({ type: "message", message: entry })
    return entry
  }
  const add = (role, text, state = "done") => put({ id: `m${++made}`, role, text, state })
  const busy = () => waiting.length > 0 || !ctx?.isIdle()
  const sendState = () => send({ type: "state", busy: busy(), model: ctx?.model?.name ?? ctx?.model?.id ?? null, messages: entries })

  const next = () => {
    if (!waiting.length || !ctx.isIdle()) return
    if (!ctx.model) {
      waiting = []
      add("error", "Pi has no model yet. Type /login in the terminal where Pi runs, or choose one with /model.")
      return send({ type: "busy", busy: false })
    }
    const said = waiting.shift()
    given = { prompt: compose(said), text: said.text }
    pi.sendUserMessage(given.prompt, { deliverAs: "followUp" })
  }

  const orders = {
    prompt(frame) {
      waiting.push(frame)
      send({ type: "busy", busy: true })
      next()
    },
    stop() {
      waiting = []
      ctx.abort()
      if (ctx.isIdle()) send({ type: "busy", busy: false })
    },
    new() {
      waiting = []
      ctx.abort()
      // Only a command may replace the session.
      pi.sendUserMessage("/nisaba-new", { expandPromptTemplates: true, deliverAs: "followUp" })
    },
    sync: sendState,
    ping: () => send({ type: "pong" }),
  }

  pi.registerCommand("nisaba-new", {
    description: "Start a new conversation in the agent panel of Nisaba",
    handler: async (_args, command) => {
      await command.waitForIdle()
      await command.newSession()
    },
  })

  pi.on("message_start", ({ message }) => {
    if (message.role === "user") {
      const text = textOf(message.content)
      add("user", given?.prompt === text ? given.text : text)
      given = undefined
    } else if (message.role === "assistant") {
      answer = undefined
      failure = undefined
    }
  })
  pi.on("message_update", ({ assistantMessageEvent: e }) => {
    if (e.type !== "text_delta" || !e.delta) return
    if (!answer) answer = add("assistant", e.delta, "running")
    else if (answer.text.length + e.delta.length <= ENTRY_CHARS) {
      answer.text += e.delta
      send({ type: "delta", id: answer.id, text: e.delta })
    }
  })
  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant") return
    const text = textOf(message.content)
    if (answer) put(Object.assign(answer, { text, state: "done" }))
    else if (text.trim()) add("assistant", text)
    answer = undefined
    // Pi may try again by itself, so a failure counts only once it settled.
    failure = message.stopReason === "error" ? message.errorMessage || "The model failed." : undefined
  })
  const calls = new Map()
  pi.on("tool_execution_start", ({ toolCallId, toolName, args }) => {
    const about = args?.path ?? args?.from ?? args?.name ?? args?.text
    calls.set(toolCallId, add("tool", [toolName, typeof about === "string" ? about.slice(0, 200) : ""].filter(Boolean).join(" "), "running"))
  })
  pi.on("tool_execution_end", ({ toolCallId, isError }) => {
    const entry = calls.get(toolCallId)
    if (entry) put(Object.assign(entry, { state: isError ? "failed" : "done" }))
    calls.delete(toolCallId)
  })
  pi.on("agent_start", () => send({ type: "busy", busy: true }))
  pi.on("agent_settled", () => {
    if (failure) add("error", failure)
    failure = undefined
    // Pi counts as idle only after this handler.
    setTimeout(() => {
      if (over) return
      next()
      send({ type: "busy", busy: busy() })
    })
  })
  pi.on("model_select", (_event, now) => {
    ctx = now
    sendState()
  })

  // ---- The tools of Nisaba, and no others

  const rpc = async (method, params, signal) => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: signal ?? AbortSignal.timeout(30_000),
    })
    if (res.status === 401) throw Object.assign(new Error("Nisaba does not know this key. Make a new one in the agent panel."), { final: true })
    if (!res.ok) throw new Error(`Nisaba answered ${res.status}`)
    const { result, error } = await res.json()
    if (error) throw new Error(error.message)
    return result
  }
  const loadTools = async () => {
    const hello = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "nisaba-pi", version: "1" } })
    guide = hello.instructions ?? ""
    for (const tool of (await rpc("tools/list", {})).tools) {
      tools.add(tool.name)
      pi.registerTool({
        name: tool.name,
        label: tool.name,
        description: tool.description ?? tool.name,
        parameters: tool.inputSchema,
        async execute(_id, args, signal) {
          const { content, isError } = await rpc("tools/call", { name: tool.name, arguments: args }, signal)
          return { content, isError: isError === true, details: undefined }
        },
      })
    }
    pi.setActiveTools([...tools])
  }
  pi.on("tool_call", ({ toolName }) =>
    tools.has(toolName) ? undefined : { block: true, reason: "Only the tools of Nisaba work while Pi answers its agent panel." },
  )
  pi.on("before_agent_start", ({ systemPrompt }) => ({
    systemPrompt: `${systemPrompt}

You answer in the agent panel of Nisaba, beside the paper. You have no access to the files or the shell of this computer. Each message starts with a <nisaba_panel> block that says which project and file the person has open and what they highlighted: "this" means that passage. Write short plain text; the panel shows no Markdown.

${guide}`,
  }))

  // ---- The connection

  const say = (text, kind = "info") => ctx?.hasUI && ctx.ui.notify(text, kind)
  const hush = () => {
    clearTimeout(silence)
    silence = setTimeout(() => socket?.close(), SILENCE_MS)
  }
  const again = () => {
    if (over) return
    clearTimeout(timer)
    timer = setTimeout(connect, RETRY_MS[Math.min(retries++, RETRY_MS.length - 1)])
  }
  const connect = async () => {
    try {
      if (!tools.size) await loadTools()
      else await rpc("ping", {})
    } catch (e) {
      if (over) return
      if (e.final || !retries) say(e.final ? e.message : `Nisaba cannot be reached: ${e.message}. Trying again.`, "error")
      if (!e.final) again()
      return
    }
    if (over) return
    const ws = new WebSocket(`${base.replace(/^http/, "ws")}/mcp/pi`, { headers: { authorization: `Bearer ${key}` } })
    socket = ws
    ws.onopen = () => {
      retries = 0
      say(`Connected to ${base}. Open the agent panel there.`)
      hush()
      sendState()
    }
    ws.onmessage = ({ data }) => {
      if (over) return
      hush()
      const frame = JSON.parse(data)
      if (Object.hasOwn(orders, frame.type)) orders[frame.type](frame)
    }
    ws.onclose = ({ code }) => {
      clearTimeout(silence)
      if (over || socket !== ws) return
      if (code === REPLACED) return say("Another Pi of yours answers the agent panel now, so this one stopped.", "warning")
      again()
    }
    ws.onerror = () => {}
  }

  pi.on("session_start", async (_event, now) => {
    ctx = now
    base = String(pi.getFlag("nisaba") ?? process.env.NISABA_URL ?? "").replace(/\/+$/, "")
    key = process.env.NISABA_KEY ?? ""
    if (!/^https?:\/\/[^/]+$/.test(base) || !key) {
      return say("Start Pi with --nisaba <address of the server> and the agent key in NISABA_KEY.", "error")
    }
    await connect()
  })
  pi.on("session_shutdown", () => {
    over = true
    clearTimeout(timer)
    clearTimeout(silence)
    socket?.close()
  })
}
