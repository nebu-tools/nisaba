/** Each browser test runs its own server with an isolated data directory. */
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { test as base, expect, type APIRequestContext, type Browser, type BrowserContext, type Page } from "@playwright/test"

function binary(): string {
  const candidates = [
    process.env.NISABA_BIN,
    process.env.CARGO_TARGET_DIR && join(process.env.CARGO_TARGET_DIR, "debug/nisaba"),
    join(import.meta.dirname, "../../target/debug/nisaba"),
    join(homedir(), ".cache/cargo-target/debug/nisaba"),
    process.env.CARGO_TARGET_DIR && join(process.env.CARGO_TARGET_DIR, "release/nisaba"),
    join(import.meta.dirname, "../../target/release/nisaba"),
    join(homedir(), ".cache/cargo-target/release/nisaba"),
  ].filter((p): p is string => Boolean(p))
  const found = candidates.find((p) => existsSync(p))
  if (!found)
    throw new Error(
      `No nisaba binary. Build it (cargo build --release -p nisaba-server) or set NISABA_BIN. Looked at: ${candidates.join(", ")}`,
    )
  return found
}

export const PASSWORD = "correct horse battery"

export class Server {
  base = ""
  readonly data = mkdtempSync(join(tmpdir(), "nisaba-e2e-"))
  private child: ChildProcess | undefined
  async start(): Promise<void> {
    const child = spawn(binary(), ["serve", "--projects-root", this.data, "--data", this.data, "--listen", "127.0.0.1:0"], {
      stdio: ["ignore", "pipe", "pipe"],
    })
    this.child = child
    let log = ""
    child.stderr!.on("data", (chunk) => (log += String(chunk)))
    this.base = await new Promise<string>((resolve, reject) => {
      child.stdout!.on("data", (chunk) => {
        const m = /listening on (http:\/\/\S+)/.exec(String(chunk))
        if (m) resolve(m[1]!)
      })
      child.on("error", reject)
      child.on("exit", (code) => reject(new Error(`the server exited with ${code}: ${log}`)))
    })
  }

  private async end(signal: NodeJS.Signals): Promise<void> {
    const child = this.child
    this.child = undefined
    if (!child || child.exitCode !== null) return
    const exited = new Promise((resolve) => child.once("exit", resolve))
    child.kill(signal)
    await exited
  }

  async dispose(): Promise<void> {
    await this.end("SIGTERM")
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

export class World {
  constructor(
    readonly server: Server,
    private readonly browser: Browser,
    private readonly contexts: BrowserContext[],
    private readonly options: Parameters<Browser["newContext"]>[0],
  ) {}

  readonly errors: string[] = []

  get base(): string {
    return this.server.base
  }

  async context(): Promise<BrowserContext> {
    const context = await this.browser.newContext({ ...this.options, baseURL: this.base })
    this.contexts.push(context)
    context.on("page", (p) => p.on("pageerror", (e) => this.errors.push(e.stack ?? e.message)))
    return context
  }

  /** Calls the API as `who` and checks the status. */
  async api<T = unknown>(
    who: Person,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    data?: unknown,
    status?: number,
  ): Promise<T> {
    const res = await who.request.fetch(`${this.base}${path}`, {
      method,
      headers: { origin: this.base },
      ...(data === undefined ? {} : { data }),
    })
    if (status !== undefined ? res.status() !== status : !res.ok())
      throw new Error(`${method} ${path} answered ${res.status()}: ${await res.text()}`)
    return (res.headers()["content-type"] ?? "").includes("json") ? ((await res.json()) as T) : (undefined as T)
  }

  /** The first account: the administrator, made by first-run setup. */
  async admin(name = "Ada Admin", email = "ada@example.org"): Promise<Person> {
    const context = await this.context()
    const res = await context.request.post(`${this.base}/api/setup`, {
      headers: { origin: this.base },
      data: { name, email, password: PASSWORD },
    })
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
    const res = await context.request.post(`${this.base}/api/login`, {
      headers: { origin: this.base },
      data: { email, password: PASSWORD },
    })
    expect(res.status()).toBe(200)
    return context
  }

  async project(
    owner: Person,
    name: string,
    files?: { path: string; text?: string; base64?: string }[],
    entrypoint?: string,
  ): Promise<ProjectInfo> {
    return this.api<ProjectInfo>(owner, "POST", "/api/projects", files ? { name, files, entrypoint } : { name })
  }

  async addMember(
    owner: Person,
    project: ProjectInfo,
    who: Person,
    role: "owner" | "editor" | "commenter" | "viewer",
  ): Promise<void> {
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
  world: async ({ browser, contextOptions, viewport }, use) => {
    const server = new Server()
    const contexts: BrowserContext[] = []
    const world = new World(server, browser, contexts, { ...contextOptions, viewport })
    try {
      await server.start()
      await use(world)
      expect(world.errors, "uncaught errors in the browser").toEqual([])
    } finally {
      await Promise.all(contexts.map((context) => context.close()))
      await server.dispose()
    }
  },
})

export { expect }

export const first = "01-jet-sheaf-atlas/manuscript/main.typ"
export const second = "02-spatial-jit-km/manuscript/main.typ"
export const papers = [
  { path: "shared/typst/paper.typ", text: "#let theorem(body) = [*Theorem.* #body]" },
  {
    path: first,
    text: `#import "/shared/typst/paper.typ": theorem
= Jet sheaf atlas

Charts overlap. Transitions are smooth.

$ x^2 + y^2 = 1 $

#theorem[The atlas is compatible.] See @atlas.

#bibliography("references.bib")`,
  },
  {
    path: first.replace("main.typ", "references.bib"),
    text: "@book{atlas, author={Ada North}, title={Local charts}, year={2026}, publisher={Press}}",
  },
  { path: second, text: '#import "/shared/typst/paper.typ": theorem\n= Spatial JIT\n\n#theorem[Distances agree.]' },
]
export const button = (p: Page, name: string | RegExp) => p.getByRole("button", { name, exact: true })
export const radio = (p: Page, name: string) => p.getByRole("radio", { name, exact: true })
export async function history(p: Page) {
  await button(p, "Project menu").click()
  await p.getByRole("menuitem", { name: "History" }).click()
  await button(p, "Name this version").waitFor()
}

export async function comment(p: Page) {
  await radio(p, "Text").click()
  await button(p, /Comment on paragraph: Charts/).press("Enter")
  const dialog = p.getByRole("dialog", { name: "New comment" })
  const range = dialog.getByRole("combobox")
  await expect(dialog.getByRole("textbox")).toBeFocused()
  await range.press("Enter")
  await expect(p.getByRole("listbox")).toBeVisible()
  await p.keyboard.press("ArrowDown")
  await p.keyboard.press("Enter")
  await expect(dialog.locator("blockquote")).toHaveText("Charts overlap.")
  const input = dialog.getByRole("textbox")
  await input.fill("Check the transition maps")
  await input.press("Control+Enter")
  await expect(p.getByRole("region", { name: "Notes", exact: true })).toContainText("Check the transition maps")
}
