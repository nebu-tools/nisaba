import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const SW_SOURCE = readFileSync(resolve(import.meta.dirname, "../../public/sw.js"), "utf8")

class FakeCache {
  entries = new Map<string, Response>()
  private keyOf(req: Request | string): string {
    const raw = typeof req === "string" ? req : req.url
    return new URL(raw, "https://nisaba.test").pathname
  }
  async match(req: Request | string): Promise<Response | undefined> {
    return this.entries.get(this.keyOf(req))
  }
  async put(req: Request | string, res: Response): Promise<void> {
    this.entries.set(this.keyOf(req), res)
  }
  async add(req: Request | string): Promise<void> {
    const key = this.keyOf(req)
    const res = await this.fetcher(key)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    this.entries.set(key, res)
  }
  async delete(req: Request | string): Promise<boolean> {
    return this.entries.delete(this.keyOf(req))
  }
  async keys(): Promise<Request[]> {
    return [...this.entries.keys()].map((p) => new Request(`https://nisaba.test${p}`))
  }
  constructor(private readonly fetcher: (url: string) => Promise<Response>) {}
}

function loadSw(fetcher: (url: string) => Promise<Response>): {
  cache: FakeCache
  sendKeep: (paths: string[]) => Promise<void>
} {
  const cache = new FakeCache(fetcher)
  const listeners = new Map<string, (event: unknown) => void>()
  const selfObj = {
    location: { origin: "https://nisaba.test" },
    skipWaiting: () => {},
    clients: { claim: () => Promise.resolve() },
    addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
  }
  const cachesObj = {
    open: async () => cache,
  }
  // Evaluate the real service worker file in an isolated function scope.
  const run = new Function("self", "caches", "fetch", SW_SOURCE) as (
    self: unknown,
    caches: unknown,
    fetch: (url: string, init?: RequestInit) => Promise<Response>,
  ) => void
  run(selfObj, cachesObj, (url) => fetcher(url))

  return {
    cache,
    sendKeep: async (paths: string[]) => {
      const pending: Promise<unknown>[] = []
      listeners.get("message")?.({
        data: { type: "keep", paths },
        waitUntil: (p: Promise<unknown>) => pending.push(p),
      })
      await Promise.all(pending)
    },
  }
}

describe("service worker deploy pruning", () => {
  it("updates / and caches all v2 assets before pruning v1 assets", async () => {
    const responses: Record<string, Response> = {
      "/shell.json": new Response(JSON.stringify({ assets: ["/assets/app-v2.js", "/assets/style-v2.css"] }), { status: 200 }),
      "/": new Response("<script src='/assets/app-v2.js'></script>", { status: 200 }),
      "/assets/app-v2.js": new Response("v2-js", { status: 200 }),
      "/assets/style-v2.css": new Response("v2-css", { status: 200 }),
    }
    const { cache, sendKeep } = loadSw(async (url) => {
      const res = responses[url]
      return res ? res.clone() : new Response("not found", { status: 404 })
    })

    // Seed cache with v1 shell and v1 assets.
    await cache.put("/", new Response("<script src='/assets/app-v1.js'></script>", { status: 200 }))
    await cache.put("/assets/app-v1.js", new Response("v1-js", { status: 200 }))

    // An open v1 tab triggers keep after v2 deploys.
    await sendKeep(["/", "/assets/app-v1.js"])

    expect(await (await cache.match("/"))?.text()).toBe("<script src='/assets/app-v2.js'></script>")
    expect(await (await cache.match("/assets/app-v2.js"))?.text()).toBe("v2-js")
    expect(await (await cache.match("/assets/style-v2.css"))?.text()).toBe("v2-css")
    expect(await cache.match("/assets/app-v1.js")).toBeUndefined()
  })

  it("skips pruning and keeps the v1 shell intact when fetching a v2 asset fails", async () => {
    const responses: Record<string, Response> = {
      "/shell.json": new Response(JSON.stringify({ assets: ["/assets/app-v2.js", "/assets/missing-v2.css"] }), { status: 200 }),
      "/": new Response("<script src='/assets/app-v2.js'></script>", { status: 200 }),
      "/assets/app-v2.js": new Response("v2-js", { status: 200 }),
    }
    const { cache, sendKeep } = loadSw(async (url) => {
      const res = responses[url]
      return res ? res.clone() : new Response("error", { status: 503 })
    })

    await cache.put("/", new Response("<script src='/assets/app-v1.js'></script>", { status: 200 }))
    await cache.put("/assets/app-v1.js", new Response("v1-js", { status: 200 }))

    await sendKeep(["/", "/assets/app-v1.js"])

    // v1 shell and v1 asset remain completely intact.
    expect(await (await cache.match("/"))?.text()).toBe("<script src='/assets/app-v1.js'></script>")
    expect(await (await cache.match("/assets/app-v1.js"))?.text()).toBe("v1-js")
    expect(await cache.match("/assets/app-v2.js")).toBeUndefined()
  })

  it("skips pruning and keeps the v1 shell intact when fetching the new / HTML fails", async () => {
    const responses: Record<string, Response> = {
      "/shell.json": new Response(JSON.stringify({ assets: ["/assets/app-v2.js"] }), { status: 200 }),
      "/assets/app-v2.js": new Response("v2-js", { status: 200 }),
    }
    const { cache, sendKeep } = loadSw(async (url) => {
      if (url === "/") throw new Error("network down")
      const res = responses[url]
      return res ? res.clone() : new Response("not found", { status: 404 })
    })

    await cache.put("/", new Response("<script src='/assets/app-v1.js'></script>", { status: 200 }))
    await cache.put("/assets/app-v1.js", new Response("v1-js", { status: 200 }))

    await sendKeep(["/", "/assets/app-v1.js"])

    expect(await (await cache.match("/"))?.text()).toBe("<script src='/assets/app-v1.js'></script>")
    expect(await (await cache.match("/assets/app-v1.js"))?.text()).toBe("v1-js")
    expect(await cache.match("/assets/app-v2.js")).toBeUndefined()
  })
})
