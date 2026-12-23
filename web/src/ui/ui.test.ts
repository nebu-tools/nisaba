import { readFileSync } from "node:fs"
import { Effect, Option } from "effect"
import { Story } from "effect/ui/testing"
import { describe, expect, it, vi } from "vitest"
import type { Project } from "../api/api.gen"
import { App, gate, LoadSession, Message } from "./App"
import { Go, Routes } from "./Router"
import { filterProjects } from "./screens/Projects"

vi.mock("../loro", () => import("loro-crdt/nodejs"))

describe("who sees what", () => {
  const session = (o: object) => ({ setup_needed: false, user: null, guest: null, ...o }) as unknown as Parameters<typeof gate>[0]
  const route = (o: object) => o as unknown as Parameters<typeof gate>[1]
  const paper = (id: string) => route({ _tag: "Workspace", params: { id }, search: {} })
  const guest = session({ guest: { id: "g", name: "Tomo", project_id: "p1" } })
  it("sets up first, then signs in", () => {
    expect(gate(session({ setup_needed: true }), route({ _tag: "Projects" })).show).toBe("setup")
    expect(gate(session({}), paper("p1")).show).toBe("sign-in")
    expect(gate(session({ user: { id: "u" } }), paper("p1")).show).toBe("route")
  })
  it("lets anybody open a link that carries its own right", () => {
    for (const _tag of ["Share", "Invite", "Reset"]) expect(gate(session({}), route({ _tag, params: { token: "t" } })).show).toBe("route")
  })
  it("keeps a guest in the shared project", () => {
    expect(gate(guest, paper("p1")).show).toBe("route")
    expect(gate(guest, paper("p2"))).toEqual({ show: "guest-elsewhere", project: "p1" })
    expect(gate(guest, route({ _tag: "Projects" })).show).toBe("sign-in")
  })
  it("knows the sign-in address, and never calls it missing", () => {
    const login = Option.getOrThrow(Routes.parse("/login"))
    expect(login._tag).toBe("Login")
    expect(gate(session({}), login).show).toBe("sign-in")
    expect(gate(guest, login).show).toBe("sign-in")
    expect(gate(session({ setup_needed: true }), login).show).toBe("setup")
    expect(gate(session({ user: { id: "u" } }), login).show).toBe("home")
  })
  it("leads from the sign-in address to the projects once someone is signed in", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(App, { route: Routes.Login() })
      s.resolve(LoadSession, Message.LoadedSession({ session: session({}) }))
      // Signed out, the address stays and the form shows.
      expect(s.pending).toEqual([])
      s.send(Message.Entered()).resolve(LoadSession, Message.LoadedSession({ session: session({ user: { id: "u" } }) }))
      s.expectExact(Go.Projects.replace()).resolve(Go.Projects.replace(), "navigated")
      s.send(Message.ChangedRoute({ route: Routes.Projects() }))
      expect(s.pending).toEqual([])
      expect(gate(s.model.session!, s.model.route).show).toBe("route")
    }).pipe(Effect.scoped, Effect.runPromise))
  it("filters projects by every word and by ownership", () => {
    const list = [{ name: "Jet sheaves", role: "owner" }, { name: "Jet engines", role: "viewer" }] as Project[]
    expect(filterProjects(list, "JET", "all")).toHaveLength(2)
    expect(filterProjects(list, "jet she", "all")).toHaveLength(1)
    expect(filterProjects(list, "", "shared").map((p) => p.name)).toEqual(["Jet engines"])
  })
})

/** The colours are promises: text at 4.5:1 and outlines at 3:1, in both themes. */
describe("contrast", () => {
  const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8")
  const tokens = new Map(Array.from(css.matchAll(/--color-([\w-]+):\s*light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\)/g), ([, name, light, dark]) => [name!, [light!, dark!] as const]))
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
  }
  const ratio = (a: string, b: string, theme: 0 | 1) => {
    const [x, y] = [a, b].map((t) => luminance((tokens.get(t) ?? expect.fail(`no token ${t}`))[theme])).sort((p, q) => q - p)
    return (x! + 0.05) / (y! + 0.05)
  }
  const text: [string, string[]][] = [
    ["ink", ["base", "surface", "raised", "sunken", "accent-soft", "warn-soft", "comment-soft", "ins-soft", "del-soft"]],
    ["ink-2", ["base", "surface", "raised", "sunken"]],
    ["ink-3", ["surface", "raised"]],
    ["accent-ink", ["accent"]],
    ["who-ink", [0, 1, 2, 3, 4, 5].map((n) => `who-${n}`)],
    ...["accent", "bad", "ins", "del", "comment"].map((c): [string, string[]] => [c, ["surface", "raised"]]),
  ]
  for (const theme of [0, 1] as const) {
    const name = ["light", "dark"][theme]
    it.each(text.flatMap(([a, on]) => on.map((b) => [a, b] as const)))(`${name}: %s on %s is readable`, (a, b) => expect(ratio(a, b, theme)).toBeGreaterThanOrEqual(4.5))
    it.each([["line-strong", "surface"], ["line-strong", "raised"], ["accent", "surface"], ["accent", "desk"], ["ok", "surface"]])(`${name}: %s against %s can be seen`, (a, b) => expect(ratio(a, b, theme)).toBeGreaterThanOrEqual(3))
  }

  it("scopes paper light-mode mark colours to .page-marks, keeps divider hit area on hover, and preserves editor scroll-past-end padding", () => {
    expect(css).not.toMatch(/^\s*\[data-kind="(?:ins|del|comment|linked)"\]/m)
    expect(css).toMatch(/\.page-marks \[data-kind="ins"\]/)
    expect(css).toMatch(/\.page-marks \[data-kind="del"\]/)
    expect(css).toMatch(/\.source-pane \.cm-content\s*\{\s*padding:\s*16px 0 40vh;\s*\}/)
    expect(css).toMatch(/\.divider:is\(:hover, :focus-visible, \[data-dragging\]\)::before\s*\{\s*background:\s*linear-gradient/)
    expect(css).not.toMatch(/\.divider:is\(:hover, :focus-visible, \[data-dragging\]\)::before\s*\{[^}]*inset:/)
    expect(css).toMatch(/\.divider-h\s*\{/)
  })
})
