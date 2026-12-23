import { call, ApiFailure } from "../api/client"
import { Effect } from "effect"
import { browserHost, SyncClient } from "./client"
import { FileIndex } from "./files"
import { Presence } from "./presence"
import { Decisions } from "./review"
import type { Project } from "../api/api.gen"
export type Identity = { id: string; name: string }
export class ProjectSession {
  readonly sync: SyncClient
  readonly index: FileIndex
  readonly presence: Presence
  readonly decisions: Decisions
  private online = () => this.sync.retryNow()
  private guard = (event: BeforeUnloadEvent) => {
    if (this.unsent) {
      event.preventDefault()
      event.returnValue = true
    }
  }
  constructor(
    readonly project: Project,
    readonly me: Identity,
  ) {
    const host = browserHost(me.id, project.id)
    host.refreshProject = async () => {
      try {
        const fresh = await Effect.runPromise(call("project_get", { params: { project: project.id }, signal: AbortSignal.timeout(10000) }))
        if (fresh.epoch !== project.epoch) return "replaced"
        const downgraded = ["editor", "owner"].includes(project.role) && fresh.role === "commenter"
        project.role = fresh.role
        if (downgraded && this.unsent) this.sync.setAccess("read")
        return fresh.role === "viewer" ? "read" : "write"
      } catch (e) {
        return e instanceof ApiFailure && e.code === "not_found" ? "removed" : "unreachable"
      }
    }
    this.sync = new SyncClient(host, project.role === "viewer" ? "read" : "write")
    this.index = new FileIndex(this.sync.doc)
    this.decisions = new Decisions(this.sync.doc)
    this.presence = new Presence(this.sync.doc, this.sync, me)
    window.addEventListener("online", this.online)
    window.addEventListener("beforeunload", this.guard)
    this.sync.start(project.epoch)
  }
  get unsent() {
    return ["saving", "unsent"].includes(this.sync.status().changes)
  }
  destroy() {
    window.removeEventListener("online", this.online)
    window.removeEventListener("beforeunload", this.guard)
    this.presence.destroy()
    this.decisions.destroy()
    this.index.destroy()
    this.sync.stop()
  }
  static scoped(project: Project, me: Identity) {
    return Effect.acquireRelease(
      Effect.sync(() => new ProjectSession(project, me)),
      (s) => Effect.sync(() => s.destroy()),
    )
  }
}
