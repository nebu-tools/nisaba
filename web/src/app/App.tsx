/**
 * The app: it picks the screen from the session and the address.
 *
 *   no account on the server  -> first-run setup
 *   nobody signed in          -> sign in
 *   /p/{id}                   -> the workspace
 *   /account, /admin          -> the account screens
 *   anything else             -> the project list
 */
import { Match, Show, Suspense, Switch, lazy, type JSX } from "solid-js"
import { Account } from "./Account"
import { Admin } from "./Admin"
import { Frame } from "./Frame"
import { Invite } from "./Invite"
import { Projects } from "./Projects"
import { ResetPassword } from "./ResetPassword"
import { follow, route } from "./router"
import { refreshSession, session } from "./session"
import { Setup, SignIn } from "./SignIn"

// The editor, the document library and the sync client load when a project opens, not for the sign-in screen.
const Workspace = lazy(() => import("./Workspace").then((m) => ({ default: m.Workspace })))

export function App(): JSX.Element {
  const ready = (): Extract<ReturnType<typeof session>, { kind: "ready" }> | undefined => {
    const s = session()
    return s.kind === "ready" ? s : undefined
  }
  const user = () => ready()?.session.user ?? undefined
  const oidcEnabled = () => ready()?.session.oidc_enabled ?? false
  const workspace = (): { project: string; file: string | undefined } | undefined => {
    const r = route()
    return r.screen === "workspace" ? r : undefined
  }
  const inviteRoute = (): { token: string } | undefined => {
    const r = route()
    return r.screen === "invite" ? r : undefined
  }
  const resetRoute = (): { token: string } | undefined => {
    const r = route()
    return r.screen === "reset" ? r : undefined
  }
  return (
    <Switch>
      <Match when={session().kind === "loading"}>
        <p class="empty center" aria-busy="true">
          Loading…
        </p>
      </Match>
      <Match when={session().kind === "error" && (session() as { message: string })}>
        {(s) => (
          <Frame narrow>
            <h1>The server did not answer</h1>
            <p class="form-error" role="alert">
              {s().message}
            </p>
            <p class="hint">This page tries again every few seconds.</p>
            <button type="button" class="primary" onClick={() => void refreshSession()}>
              Try now
            </button>
          </Frame>
        )}
      </Match>
      <Match when={ready()?.session.setup_needed}>
        <Setup codeNeeded={ready()!.session.setup_code_needed} />
      </Match>
      <Match when={inviteRoute()}>
        {(inv) => <Invite token={inv().token} user={user()} oidcEnabled={oidcEnabled()} />}
      </Match>
      <Match when={resetRoute()}>
        {(rst) => <ResetPassword token={rst().token} />}
      </Match>
      <Match when={!user()}>
        <SignIn oidcEnabled={oidcEnabled()} />
      </Match>
      {/* A new project, or another person, is a new workspace. */}
      <Match when={workspace()}>
        <Show when={`${user()!.id}/${workspace()!.project}`} keyed>
          {(_key) => (
            <Suspense
              fallback={
                <p class="empty center" aria-busy="true">
                  Opening the project…
                </p>
              }
            >
              <Workspace project={workspace()!.project} user={user()!} file={workspace()!.file} />
            </Suspense>
          )}
        </Show>
      </Match>
      <Match when={route().screen === "account"}>
        <Account user={user()!} />
      </Match>
      <Match when={route().screen === "admin"}>
        <Admin user={user()!} />
      </Match>
      <Match when={route().screen === "missing"}>
        <Frame narrow>
          <h1>No such page</h1>
          <p class="lead">This address leads nowhere in Nisaba.</p>
          <a href="/" onClick={follow}>
            Go to your projects
          </a>
        </Frame>
      </Match>
      <Match when={true}>
        <Projects user={user()!} />
      </Match>
    </Switch>
  )
}
