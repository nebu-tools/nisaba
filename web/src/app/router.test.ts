import { describe, expect, it, vi } from "vitest"

// The router reads the address when it loads; give it one.
vi.stubGlobal("location", { pathname: "/", search: "" })
vi.stubGlobal("window", { addEventListener: () => {} })
const { parseRoute, projectPath } = await import("./router")

describe("the address", () => {
  it("names each screen", () => {
    expect(parseRoute("/")).toEqual({ screen: "projects" })
    expect(parseRoute("/account")).toEqual({ screen: "account" })
    expect(parseRoute("/admin")).toEqual({ screen: "admin" })
    expect(parseRoute("/p/abc123")).toEqual({ screen: "workspace", project: "abc123", file: undefined })
    expect(parseRoute("/p/abc123", "?file=chapters%2Ftides.typ")).toEqual({ screen: "workspace", project: "abc123", file: "chapters/tides.typ" })
    expect(parseRoute("/invite/tok123")).toEqual({ screen: "invite", token: "tok123" })
    expect(parseRoute("/reset/rst456")).toEqual({ screen: "reset", token: "rst456" })
  })

  it("calls everything else missing", () => {
    for (const path of ["/p", "/p/a/b", "/nothing", "/account/x"]) expect(parseRoute(path), path).toEqual({ screen: "missing" })
  })

  it("writes a project's address so that it reads back", () => {
    const path = projectPath("abc", "a b/ü.typ")
    const [pathname, search] = path.split("?")
    expect(parseRoute(pathname!, `?${search}`)).toEqual({ screen: "workspace", project: "abc", file: "a b/ü.typ" })
  })
})
