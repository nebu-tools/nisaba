import { describe as suite, expect, it } from "vitest"
import type { Link, SyncStatus } from "./client"
import { OFFLINE_BANNER_MS, STALLED_MS, describe } from "./status"

const NOW = 1_000_000
const at = (link: Link, more: Partial<SyncStatus> = {}): SyncStatus => ({ link, access: "write", demoted: false, changes: "saved", pendingSince: undefined, ...more })
const live: Link = { kind: "live" }
const away = (cause: "network" | "restarting" | "busy"): Link => ({ kind: "reconnecting", cause, retryAt: NOW + 4_000 })
const ended = (why: "signed-out" | "removed" | "full" | "failed" | "updated" | "replaced", reason = ""): Link => ({ kind: "ended", why, reason })

suite("the words for the connection and the changes", () => {
  it("says Connecting before the first answer", () => {
    expect(describe(at({ kind: "connecting" }, { changes: "unknown" }), NOW, NOW)).toMatchObject({ state: "connecting", line: "Connecting…", tone: "busy" })
    // An edit made meanwhile is not on the server, and the line says where it is.
    expect(describe(at({ kind: "connecting" }, { changes: "kept" }), NOW, NOW)).toMatchObject({ line: "Connecting… Changes are kept on this device.", tone: "warn" })
  })

  it("says Saved only when the server has every change", () => {
    expect(describe(at(live), NOW, NOW)).toEqual({ state: "saved", line: "Saved", tone: "ok" })
    expect(describe(at(live, { changes: "saving", pendingSince: NOW - 100 }), NOW, NOW)).toMatchObject({ state: "saving", line: "Saving…" })
  })

  it("says so when the server has not confirmed for 10 s", () => {
    const shown = describe(at(live, { changes: "saving", pendingSince: NOW - STALLED_MS }), NOW, NOW)
    expect(shown).toMatchObject({ state: "stalled", tone: "warn" })
    expect(shown.banner?.text).toContain("has not confirmed your last changes for 10 s")
  })

  it("tells offline with everything saved from offline with changes on the device", () => {
    expect(describe(at(away("network")), NOW, NOW).line).toBe("Offline. Everything is saved.")
    const kept = describe(at(away("network"), { changes: "kept" }), NOW, NOW)
    expect(kept).toMatchObject({ state: "offline", line: "Offline. Changes are kept on this device.", tone: "warn" })
    expect(kept.banner).toBeUndefined()
  })

  it("explains offline in a banner after 10 s, with the time to the next try and a button", () => {
    const shown = describe(at(away("network"), { changes: "kept" }), NOW, NOW - OFFLINE_BANNER_MS)
    expect(shown.banner?.text).toContain("Trying again in 4 s.")
    expect(shown.banner?.actions).toEqual(["retry"])
    expect(shown.banner?.urgent).toBe(false)
  })

  it("names a server that restarts and a server that says try again later", () => {
    expect(describe(at(away("restarting")), NOW, NOW)).toMatchObject({ state: "restarting", line: "The server is restarting. Everything is saved." })
    const busy = describe(at(away("busy"), { changes: "kept" }), NOW, NOW)
    expect(busy).toMatchObject({ state: "busy", line: "The server is busy. Changes are kept on this device.", tone: "warn" })
    expect(busy.banner?.text).toContain("try again later")
  })

  it("says read-only in one line for a viewer, and why after a role change", () => {
    const viewer = describe(at(live, { access: "read" }), NOW, NOW)
    expect(viewer).toMatchObject({ state: "read-only", line: "Read-only", tone: "ok" })
    expect(viewer.banner).toMatchObject({ urgent: false, actions: [] })
    const demoted = describe(at(live, { access: "read", demoted: true, changes: "kept" }), NOW, NOW)
    expect(demoted).toMatchObject({ state: "demoted", line: "Read-only", tone: "warn" })
    expect(demoted.banner?.text).toContain("Your role changed")
    expect(demoted.banner?.text).toContain("kept on this device and were not sent")
    expect(demoted.banner?.actions).toEqual(["download"])
  })

  it("says signed out with the server's reason and a way to sign in", () => {
    const shown = describe(at(ended("signed-out", "your session expired; sign in again"), { changes: "kept" }), NOW, NOW)
    expect(shown).toMatchObject({ state: "signed-out", line: "Signed out", tone: "bad" })
    expect(shown.banner?.text).toContain("your session expired; sign in again")
    expect(shown.banner?.text).toContain("sent after you sign in")
    expect(shown.banner).toMatchObject({ actions: ["sign-in"], urgent: true })
  })

  it("says no access after removal and offers the unsent text", () => {
    const shown = describe(at(ended("removed", "you are no longer a member of this project"), { changes: "kept" }), NOW, NOW)
    expect(shown).toMatchObject({ state: "removed", line: "No access" })
    expect(shown.banner?.actions).toEqual(["download", "projects"])
    expect(describe(at(ended("removed")), NOW, NOW).banner?.actions).toEqual(["projects"])
  })

  it("says the project is full, that sync failed, and that a reload is needed", () => {
    expect(describe(at(ended("full"), { changes: "kept" }), NOW, NOW)).toMatchObject({ state: "full", line: "Not saved: the project is full" })
    expect(describe(at(ended("failed"), { changes: "kept" }), NOW, NOW).banner?.actions).toEqual(["reload"])
    expect(describe(at(ended("updated")), NOW, NOW)).toMatchObject({ state: "updated", line: "Reload needed" })
  })

  it("says project replaced and offers unsent-change download only when changes are unsent", () => {
    const clean = describe(at(ended("replaced", "this project was replaced by an archive import"), { changes: "saved" }), NOW, NOW)
    expect(clean).toMatchObject({ state: "replaced", line: "Project replaced", tone: "bad" })
    expect(clean.banner?.actions).toEqual(["reload-project"])
    expect(clean.banner?.urgent).toBe(true)

    const dirty = describe(at(ended("replaced", "this project was replaced by an archive import"), { changes: "kept" }), NOW, NOW)
    expect(dirty).toMatchObject({ state: "replaced", line: "Project replaced", tone: "bad" })
    expect(dirty.banner?.actions).toEqual(["download-unsent", "clear-reload"])
    expect(dirty.banner?.urgent).toBe(true)

    const unsafe = describe(at(ended("replaced"), { changes: "unsafe" }), NOW, NOW)
    expect(unsafe).toMatchObject({ state: "replaced", line: "Project replaced", tone: "bad" })
    expect(unsafe.banner?.actions).toEqual(["download-unsent", "clear-reload"])
  })

  it("puts a change that is only in memory before everything else", () => {
    for (const link of [live, away("network"), ended("signed-out")]) {
      expect(describe(at(link, { changes: "unsafe" }), NOW, NOW)).toMatchObject({ state: "unsafe", line: "Not saved on this device", tone: "bad" })
    }
  })
})
