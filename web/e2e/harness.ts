/**
 * The test harness: a real `nisaba` server per test, and short ways to make
 * accounts and projects through its API.
 *
 * A test drives the connection states from the server side: it stops the
 * server, kills it, starts it again on the same port and data directory,
 * changes a role, removes a member, or ends a session.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { test as base, expect, type APIRequestContext, type Browser, type BrowserContext, type Page } from "@playwright/test"

function binary(): string {
  const candidates = [
    process.env.NISABA_BIN,
    process.env.CARGO_TARGET_DIR && join(process.env.CARGO_TARGET_DIR, "release/nisaba"),
    join(import.meta.dirname, "../../target/release/nisaba"),
    join(homedir(), ".cache/cargo-target/release/nisaba"),
  ].filter((p): p is string => Boolean(p))
  const found = candidates.find((p) => existsSync(p))
  if (!found) throw new Error(`No nisaba binary. Build it (cargo build --release -p nisaba-server) or set NISABA_BIN. Looked at: ${candidates.join(", ")}`)
  return found
}

export const PASSWORD = "correct horse battery"

export class Server {
  base = ""
  readonly data = mkdtempSync(join(tmpdir(), "nisaba-e2e-"))
  private child: ChildProcess | undefined
  private port = 0

  constructor(private readonly extraArgs: string[] = []) {}

  /** Starts the server; the first start picks a free port and later starts reuse it. */
  async start(): Promise<void> {
    const child = spawn(
      binary(),
      ["serve", "--data", this.data, "--listen", `127.0.0.1:${this.port}`, ...this.extraArgs],
      { stdio: ["ignore", "pipe", "pipe"] },
    )
    this.child = child
    let log = ""
    child.stderr!.on("data", (chunk) => (log += String(chunk)))
    this.base = await new Promise<string>((resolve, reject) => {
      child.stdout!.on("data", (chunk) => {
        const m = /listening on (http:\/\/\S+)/.exec(String(chunk))
        if (m) resolve(m[1]!)
      })
      child.on("exit", (code) => reject(new Error(`the server exited with ${code}: ${log}`)))
    })
    this.port = Number(new URL(this.base).port)
  }

  private async end(signal: NodeJS.Signals): Promise<void> {
    const child = this.child
    this.child = undefined
    if (!child || child.exitCode !== null) return
    const exited = new Promise((resolve) => child.once("exit", resolve))
    child.kill(signal)
    await exited
  }

  /** SIGTERM: the server closes every sync socket with 1012 and exits. */
  stop(): Promise<void> {
    return this.end("SIGTERM")
  }

  /** SIGKILL: the connection is lost without a close frame. */
  kill(): Promise<void> {
    return this.end("SIGKILL")
  }

  /** Runs SQL on the server's database, as a test's way to move time. */
  sql(statement: string): string {
    return execFileSync("sqlite3", [join(this.data, "nisaba.db"), statement], { encoding: "utf8" })
  }

  async dispose(): Promise<void> {
    await this.kill()
    rmSync(this.data, { recursive: true, force: true })
  }
}

/** One person: their browser context, signed in, and their account. */
export interface Person {
  context: BrowserContext
  request: APIRequestContext
  id: string
  email: string
  name: string
}

export interface ProjectInfo {
  id: string
  name: string
}

/**
 * On a busy machine, about one navigation in thirty of a new Firefox page is never reported to Playwright:
 * the page loads and syncs, and `goto` waits until the test's time is over, also with `waitUntil: "commit"`.
 * So a navigation that is not reported within 10 s is made once more.
 */
function navigateTwice(page: Page): void {
  const goto = page.goto.bind(page)
  page.goto = async (url, options) => {
    try {
      return await goto(url, { timeout: 10_000, ...options })
    } catch (error) {
      if (!(error instanceof Error) || !/Timeout/.test(error.message)) throw error
      const sameTarget = (() => {
        try {
          const cur = new URL(page.url())
          const want = new URL(url)
          return cur.origin === want.origin && cur.pathname === want.pathname
        } catch {
          return page.url() === url
        }
      })()
      if (sameTarget && (await page.evaluate(() => document.readyState).catch(() => "")) === "complete") return null
      return goto(url, options)
    }
  }
}

export class World {
  constructor(
    readonly server: Server,
    private readonly browser: Browser,
    private readonly contexts: BrowserContext[],
    private readonly options: Parameters<Browser["newContext"]>[0],
  ) {}

  get base(): string {
    return this.server.base
  }

  async context(): Promise<BrowserContext> {
    const context = await this.browser.newContext({ ...this.options, baseURL: this.base })
    this.contexts.push(context)
    context.on("page", navigateTwice)
    return context
  }

  /** Calls the API as `who` and checks the status. */
  async api<T = unknown>(who: Person, method: "GET" | "POST" | "PATCH" | "DELETE", path: string, data?: unknown, status?: number): Promise<T> {
    const res = await who.request.fetch(`${this.base}${path}`, { method, headers: { origin: this.base }, ...(data === undefined ? {} : { data }) })
    if (status !== undefined ? res.status() !== status : !res.ok()) throw new Error(`${method} ${path} answered ${res.status()}: ${await res.text()}`)
    return (res.headers()["content-type"] ?? "").includes("json") ? ((await res.json()) as T) : (undefined as T)
  }

  /** The first account: the administrator, made by first-run setup. */
  async admin(name = "Ada Admin", email = "ada@example.org"): Promise<Person> {
    const context = await this.context()
    const res = await context.request.post(`${this.base}/api/setup`, { headers: { origin: this.base }, data: { name, email, password: PASSWORD } })
    expect(res.status()).toBe(201)
    const user = (await res.json()) as { id: string }
    return { context, request: context.request, id: user.id, email, name }
  }

  /** Another account, made by the administrator and signed in, in its own browser context. */
  async person(admin: Person, name: string, email: string): Promise<Person> {
    const user = await this.api<{ id: string }>(admin, "POST", "/api/admin/users", { name, email, password: PASSWORD })
    const context = await this.signIn(email)
    return { context, request: context.request, id: user.id, email, name }
  }

  /** A new browser context signed in as `email`: another device of that person. */
  async signIn(email: string): Promise<BrowserContext> {
    const context = await this.context()
    const res = await context.request.post(`${this.base}/api/login`, { headers: { origin: this.base }, data: { email, password: PASSWORD } })
    expect(res.status()).toBe(200)
    return context
  }

  async project(owner: Person, name: string, files?: { path: string; text?: string; base64?: string }[]): Promise<ProjectInfo> {
    return this.api<ProjectInfo>(owner, "POST", "/api/projects", files ? { name, files } : { name })
  }

  async addMember(owner: Person, project: ProjectInfo, who: Person, role: "owner" | "editor" | "commenter" | "viewer"): Promise<void> {
    await this.api(owner, "POST", `/api/projects/${project.id}/members`, { email: who.email, role })
  }

  /** The text of a file as the server holds it. */
  async serverText(who: Person, project: ProjectInfo, path = "main.typ"): Promise<string | undefined> {
    const files = await this.api<{ path: string; text?: string }[]>(who, "GET", `/api/projects/${project.id}/files`)
    return files.find((f) => f.path === path)?.text ?? undefined
  }

  /** Opens a project's workspace and waits for the editor. */
  async open(who: Person, project: ProjectInfo, file?: string): Promise<Page> {
    const page = await who.context.newPage()
    await page.goto(`${this.base}/p/${project.id}${file ? `?file=${encodeURIComponent(file)}` : ""}`)
    await page.locator(".cm-content").waitFor()
    return page
  }
}

export const test = base.extend<{ world: World }>({
  world: async ({ browser, contextOptions }, use) => {
    const server = new Server()
    await server.start()
    const contexts: BrowserContext[] = []
    await use(new World(server, browser, contexts, contextOptions))
    for (const context of contexts) await context.close().catch(() => {})
    await server.dispose()
  },
})

export { expect }

/** The line in the top bar that says where the changes are. */
export const saveState = (page: Page) => page.locator("#save-state")
export const banner = (page: Page) => page.locator("#sync-banner")

/** Puts the cursor at the end of the editor's text and types. */
export async function typeAtEnd(page: Page, text: string): Promise<void> {
  await page.locator(".cm-content").click()
  await page.keyboard.press("ControlOrMeta+End")
  await page.keyboard.type(text)
}

/** The editor's text as the page holds it. */
export const editorText = (page: Page): Promise<string> => page.evaluate(() => (window as unknown as { __nisaba: { text(): string } }).__nisaba.text())

/** Every selection of the editor, as the text it covers. */
export const selectedTexts = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const hook = (window as unknown as { __nisaba: { text(): string; selections(): { from: number; to: number }[] } }).__nisaba
    const text = hook.text()
    return hook.selections().map((r) => text.slice(r.from, r.to))
  })

/**
 * Puts long text in place of the selection as one edit, as a paste does. Typing megabytes would take minutes,
 * and a browser lets a test fill the clipboard only in some engines.
 */
export async function paste(page: Page, text: string): Promise<void> {
  await page.evaluate((value) => (window as unknown as { __nisaba: { insert(text: string): void } }).__nisaba.insert(value), text)
}
