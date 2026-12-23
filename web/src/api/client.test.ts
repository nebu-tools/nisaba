import { Effect } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ApiFailure, call, localDate, urlOf, whenSignedOut } from "./client"

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

afterEach(() => vi.unstubAllGlobals())

describe("the API call", () => {
  it("fills the path and the query from the route table", () => {
    expect(urlOf("project_get", { project: "a b/c" })).toBe("/api/projects/a%20b%2Fc")
    expect(urlOf("export", { project: "p1" }, { today: "2026-12-31", view: null })).toBe("/api/projects/p1/export.pdf?today=2026-12-31")
    expect(urlOf("asset_upload", { project: "p1" }, { path: "figures/a b.png" })).toBe("/api/projects/p1/assets?path=figures%2Fa+b.png")
  })

  it("sends JSON with the route's method and gives back the answer", async () => {
    const fetch = vi.fn(() => Promise.resolve(json(201, { id: "p1", name: "Notes" })))
    vi.stubGlobal("fetch", fetch)
    expect(await Effect.runPromise(call("project_create", { body: { name: "Notes" } }))).toEqual({ id: "p1", name: "Notes" })
    expect(fetch).toHaveBeenCalledWith("/api/projects", {
      signal: expect.any(AbortSignal),
      method: "POST",
      body: '{"name":"Notes"}',
      headers: { "content-type": "application/json" },
    })
  })

  it("answers nothing for 204 and a blob for a file", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(null, { status: 204 })))
    expect(await Effect.runPromise(call("logout"))).toBeUndefined()
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("%PDF", { status: 200, headers: { "content-type": "application/pdf" } })))
    expect(await Effect.runPromise(call("export", { params: { project: "p" }, query: {} }))).toBeInstanceOf(Blob)
  })

  it("turns the server's error into a failure with its code, field, wait and problems", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        json(429, { code: "too_many_attempts", message: "too many failed sign-ins; try again in 4 s", retry_after: 4, field: null }),
      ),
    )
    const error = await Effect.runPromise(call("login", { body: { email: "a@example.org", password: "x" } })).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiFailure)
    expect(error).toMatchObject({
      code: "too_many_attempts",
      retryAfter: 4,
      field: undefined,
      message: "too many failed sign-ins; try again in 4 s",
    })
    vi.stubGlobal("fetch", () =>
      Promise.resolve(json(400, { code: "invalid_field", message: "a password has at least 8 characters", field: "password" })),
    )
    expect(await Effect.runPromise(call("login", { body: { email: "a", password: "x" } })).catch((e: unknown) => e)).toMatchObject({
      code: "invalid_field",
      field: "password",
    })
  })

  it("calls a lost connection and a foreign error page unreachable", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")))
    expect(await Effect.runPromise(call("session")).catch((e: unknown) => e)).toMatchObject({ code: "unreachable" })
    vi.stubGlobal("fetch", () =>
      Promise.resolve(new Response("<html>Bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } })),
    )
    expect(await Effect.runPromise(call("session")).catch((e: unknown) => e)).toMatchObject({ code: "unreachable" })
  })

  it("tells the app when any route says nobody is signed in", async () => {
    const signedOut = vi.fn()
    whenSignedOut(signedOut)
    vi.stubGlobal("fetch", () => Promise.resolve(json(401, { code: "not_signed_in", message: "sign in first" })))
    await Effect.runPromise(call("projects_list")).catch(() => {})
    expect(signedOut).toHaveBeenCalledTimes(1)
    whenSignedOut(() => {})
  })
})

describe("the export date", () => {
  it("is the local calendar date", () => {
    // 23:30 local time on 31 December is still that day here, whatever UTC says.
    expect(localDate(new Date(2026, 11, 31, 23, 30))).toBe("2026-12-31")
    expect(localDate(new Date(2027, 0, 1, 0, 5))).toBe("2027-01-01")
  })
})

it("reads Retry-After seconds when the server omits the body field", async () => {
  const response = json(429, { code: "too_many_attempts", message: "Try again." })
  response.headers.set("Retry-After", "12")
  vi.stubGlobal("fetch", () => Promise.resolve(response))
  await expect(Effect.runPromise(call("session"))).rejects.toMatchObject({ retryAfter: 12 })
})

it("uploads binary data intact and keeps JSON assets as files", async () => {
  const bytes = new Uint8Array([0, 255, 1])
  const fetch = vi.fn(() => Promise.resolve(json(201, { hash: "abc" })))
  vi.stubGlobal("fetch", fetch)
  await Effect.runPromise(call("asset_upload", { params: { project: "p" }, query: { path: "a.png" }, body: bytes }))
  expect(fetch).toHaveBeenCalledWith(
    "/api/projects/p/assets?path=a.png",
    expect.objectContaining({ body: bytes, headers: { "content-type": "application/octet-stream" } }),
  )
  vi.stubGlobal("fetch", () => Promise.resolve(json(200, { x: 1 })))
  expect(await Effect.runPromise(call("asset_get", { params: { project: "p", hash: "h" } }))).toBeInstanceOf(Blob)
})
