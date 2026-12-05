/**
 * The address bar as a signal. The server answers every path it does not
 * know with the client, so these paths survive a reload.
 *
 *   /            the project list
 *   /p/{id}      the workspace of a project; `?file=` names the open file
 *   /account     the account screen
 *   /admin       the administrator's account screen
 */
import { createSignal } from "solid-js"

export type Route =
  | { screen: "projects" }
  | { screen: "workspace"; project: string; file: string | undefined }
  | { screen: "account" }
  | { screen: "admin" }
  | { screen: "invite"; token: string }
  | { screen: "reset"; token: string }
  | { screen: "missing" }

export function parseRoute(pathname: string, search = ""): Route {
  const parts = pathname.split("/").filter(Boolean)
  if (parts.length === 0) return { screen: "projects" }
  if (parts[0] === "p" && parts.length === 2) {
    return { screen: "workspace", project: decodeURIComponent(parts[1]!), file: new URLSearchParams(search).get("file") ?? undefined }
  }
  if (parts[0] === "invite" && parts.length === 2) {
    return { screen: "invite", token: decodeURIComponent(parts[1]!) }
  }
  if (parts[0] === "reset" && parts.length === 2) {
    return { screen: "reset", token: decodeURIComponent(parts[1]!) }
  }
  if (parts.length === 1 && parts[0] === "account") return { screen: "account" }
  if (parts.length === 1 && parts[0] === "admin") return { screen: "admin" }
  return { screen: "missing" }
}

export const projectPath = (id: string, file?: string): string =>
  `/p/${encodeURIComponent(id)}${file ? `?file=${encodeURIComponent(file)}` : ""}`

const [current, setCurrent] = createSignal<Route>(parseRoute(location.pathname, location.search))
export const route = current

window.addEventListener("popstate", () => setCurrent(parseRoute(location.pathname, location.search)))

export function navigate(path: string, how: "push" | "replace" = "push"): void {
  if (how === "push") history.pushState(null, "", path)
  else history.replaceState(null, "", path)
  setCurrent(parseRoute(location.pathname, location.search))
}

/** Records the open file in the address without making a history entry or changing the screen. */
export function noteFile(project: string, file: string): void {
  history.replaceState(null, "", projectPath(project, file))
}

/** For `onClick` of an in-app link: follows it without a page load, unless the person asked for a new tab. */
export function follow(event: MouseEvent): void {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  const anchor = event.currentTarget as HTMLAnchorElement
  event.preventDefault()
  navigate(anchor.pathname + anchor.search)
}
