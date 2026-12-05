import { afterEach, describe, expect, it, vi } from "vitest"
import type { Session, User } from "./api.gen"

const alice: User = { id: "u-alice", name: "Alice", email: "alice@example.org", is_admin: false, has_password: true }
const bob: User = { id: "u-bob", name: "Bob", email: "bob@example.org", is_admin: false, has_password: true }

function makeSession(user: User | null): Session {
  return { user, expires_at: null, setup_needed: false, setup_code_needed: false, oidc_enabled: false }
}

class FakeBroadcastChannel {
  static channels = new Map<string, Set<FakeBroadcastChannel>>()
  onmessage: ((event: MessageEvent) => void) | null = null
  constructor(readonly name: string) {
    let set = FakeBroadcastChannel.channels.get(name)
    if (!set) {
      set = new Set()
      FakeBroadcastChannel.channels.set(name, set)
    }
    set.add(this)
  }
  postMessage(data: unknown): void {
    for (const peer of FakeBroadcastChannel.channels.get(this.name) ?? []) {
      if (peer !== this) peer.onmessage?.({ data } as MessageEvent)
    }
  }
  close(): void {
    FakeBroadcastChannel.channels.get(this.name)?.delete(this)
  }
}

describe("cross-tab session synchronization", () => {
  afterEach(() => {
    FakeBroadcastChannel.channels.clear()
    vi.restoreAllMocks()
    vi.resetModules()
    vi.unstubAllGlobals()
  })

  it("updates immediately when another tab broadcasts sign-out or account switch", async () => {
    let serverUser: User | null = alice
    const listeners = new Map<string, Set<(e: unknown) => void>>()
    const storage = new Map<string, string>()

    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
    })
    vi.stubGlobal("window", {
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        let set = listeners.get(type)
        if (!set) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(fn)
      },
    })
    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener: () => {},
    })
    vi.stubGlobal("setInterval", () => 0)
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        new Response(JSON.stringify(makeSession(serverUser)), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    )

    const mod = await import("./session")
    mod.startSession()
    await new Promise((r) => setTimeout(r, 0))
    expect(mod.currentUser()?.id).toBe(alice.id)

    // Another tab switches to Bob via BroadcastChannel.
    serverUser = bob
    const peer = new FakeBroadcastChannel("nisaba.session")
    peer.postMessage({ userId: bob.id })
    // Immediately leaves Alice's state before the async refresh finishes.
    expect(mod.currentUser()?.id).not.toBe(alice.id)
    await new Promise((r) => setTimeout(r, 0))
    expect(mod.currentUser()?.id).toBe(bob.id)

    // Another tab signs out via storage event fallback.
    serverUser = null
    for (const fn of listeners.get("storage") ?? []) {
      fn({ key: "nisaba.user", newValue: null })
    }
    expect(mod.currentUser()).toBeUndefined()
    await new Promise((r) => setTimeout(r, 0))
    expect(mod.currentUser()).toBeUndefined()
  })

  it("ignores a delayed older session response after a cross-tab account switch", async () => {
    const storage = new Map<string, string>()
    const pending: Array<(res: Response) => void> = []

    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
    })
    vi.stubGlobal("window", { addEventListener: () => {} })
    vi.stubGlobal("document", { visibilityState: "visible", addEventListener: () => {} })
    vi.stubGlobal("setInterval", () => 0)
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((resolve) => {
          pending.push(resolve)
        }),
    )

    const mod = await import("./session")
    mod.startSession()
    expect(pending).toHaveLength(1)
    const resolveAlice = pending[0]!

    // Before Alice's response arrives, another tab switches to Bob.
    const peer = new FakeBroadcastChannel("nisaba.session")
    peer.postMessage({ userId: bob.id })
    expect(pending).toHaveLength(2)
    const resolveBob = pending[1]!

    // Bob's refresh resolves first.
    resolveBob(
      new Response(JSON.stringify(makeSession(bob)), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )
    await new Promise((r) => setTimeout(r, 0))
    expect(mod.currentUser()?.id).toBe(bob.id)
    expect(JSON.parse(storage.get("nisaba.user") ?? "null")?.id).toBe(bob.id)

    // Now the older Alice response arrives late: it must be discarded.
    resolveAlice(
      new Response(JSON.stringify(makeSession(alice)), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )
    await new Promise((r) => setTimeout(r, 0))
    expect(mod.currentUser()?.id).toBe(bob.id)
    expect(JSON.parse(storage.get("nisaba.user") ?? "null")?.id).toBe(bob.id)
  })
})
