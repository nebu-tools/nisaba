/**
 * Accepting a project invitation link (`/invite/{token}`).
 *
 * Shows the project name and role. A signed-in user joins with one click;
 * a signed-out visitor can create a new account, sign in with an existing
 * password account, or sign in with SSO when OIDC is enabled.
 */
import { Match, Show, Switch, createResource, createSignal, type JSX } from "solid-js"
import { ApiFailure, call } from "./api"
import { LIMITS, type User } from "./api.gen"
import { Frame } from "./Frame"
import { roleLabel } from "./Members"
import { follow, navigate, projectPath } from "./router"
import { refreshSession } from "./session"
import { Field, Submit, createForm } from "./ui"

export function Invite(props: { token: string; user: User | undefined; oidcEnabled: boolean }): JSX.Element {
  const [info] = createResource(
    () => props.token,
    (token) => call("invitation_get", { params: { token } }),
  )
  const [mode, setMode] = createSignal<"register" | "login">("register")
  const [joinError, setJoinError] = createSignal<string>()
  const [joining, setJoining] = createSignal(false)

  const joinSignedIn = async (): Promise<void> => {
    setJoinError(undefined)
    setJoining(true)
    try {
      const accepted = await call("invitation_accept", {
        params: { token: props.token },
        body: {},
      })
      await refreshSession()
      navigate(projectPath(accepted.project_id), "replace")
    } catch (error) {
      setJoinError(error instanceof ApiFailure ? error.message : String(error))
    } finally {
      setJoining(false)
    }
  }

  const registerForm = createForm({
    fields: ["name", "email", "password"],
    fieldOf: { email_taken: "email" },
    submit: async (v) => {
      const accepted = await call("invitation_accept", {
        params: { token: props.token },
        body: {
          mode: "register",
          name: v.name ?? "",
          email: v.email ?? "",
          password: v.password ?? "",
        },
      })
      await refreshSession()
      navigate(projectPath(accepted.project_id), "replace")
    },
  })

  const loginForm = createForm({
    fields: ["email", "password"],
    fieldOf: { wrong_credentials: "password" },
    submit: async (v) => {
      const accepted = await call("invitation_accept", {
        params: { token: props.token },
        body: {
          mode: "login",
          email: v.email ?? "",
          password: v.password ?? "",
        },
      })
      await refreshSession()
      navigate(projectPath(accepted.project_id), "replace")
    },
  })

  return (
    <Frame narrow>
      <Switch>
        <Match when={info.loading}>
          <p class="empty" aria-busy="true">
            Checking invitation…
          </p>
        </Match>
        <Match when={info.error}>
          <h1>Invitation not found</h1>
          <p class="form-error" role="alert">
            {info.error instanceof ApiFailure ? info.error.message : "This invitation link is not valid."}
          </p>
          <p class="after-form">
            <a href="/" onClick={follow}>
              Go to Nisaba
            </a>
          </p>
        </Match>
        <Match when={info()}>
          {(inv) => (
            <>
              <h1>Join {inv().project_name}</h1>
              <p class="lead">
                You have been invited as <strong>{roleLabel(inv().role)}</strong>.
              </p>

              <Switch>
                <Match when={inv().status === "used"}>
                  <p class="form-error" role="alert">
                    This invitation has already been used.
                  </p>
                  <p class="after-form">
                    <a href="/" onClick={follow}>
                      Go to Nisaba
                    </a>
                  </p>
                </Match>
                <Match when={inv().status === "expired"}>
                  <p class="form-error" role="alert">
                    This invitation has expired. Ask a project owner for a new link.
                  </p>
                  <p class="after-form">
                    <a href="/" onClick={follow}>
                      Go to Nisaba
                    </a>
                  </p>
                </Match>
                <Match when={props.user}>
                  {(u) => (
                    <div class="invite-box">
                      <p class="hint">
                        Signed in as <strong>{u().name}</strong> ({u().email}).
                      </p>
                      <Show when={joinError()}>
                        <p class="form-error" role="alert">
                          {joinError()}
                        </p>
                      </Show>
                      <div class="button-row">
                        <button type="button" class="primary" disabled={joining()} onClick={() => void joinSignedIn()}>
                          {joining() ? "Joining…" : "Join project"}
                        </button>
                        <a href="/" onClick={follow}>
                          Cancel
                        </a>
                      </div>
                    </div>
                  )}
                </Match>
                <Match when={true}>
                  <div class="mode-tabs" role="tablist" aria-label="How to join">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={mode() === "register"}
                      class={mode() === "register" ? "primary" : "quiet"}
                      onClick={() => setMode("register")}
                    >
                      Create account
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={mode() === "login"}
                      class={mode() === "login" ? "primary" : "quiet"}
                      onClick={() => setMode("login")}
                    >
                      Sign in
                    </button>
                  </div>

                  <Show when={mode() === "register"}>
                    <form onSubmit={registerForm.submit} novalidate>
                      <Field form={registerForm} name="name" label="Name" maxLength={LIMITS.nameMaxChars} autocomplete="name" autofocus />
                      <Field form={registerForm} name="email" label="Email" type="email" required autocomplete="username" />
                      <Field
                        form={registerForm}
                        name="password"
                        label="Password"
                        type="password"
                        hint={`At least ${LIMITS.passwordMinChars} characters.`}
                        required
                        autocomplete="new-password"
                      />
                      <Submit form={registerForm}>Create account and join</Submit>
                    </form>
                  </Show>

                  <Show when={mode() === "login"}>
                    <form onSubmit={loginForm.submit} novalidate>
                      <Field form={loginForm} name="email" label="Email" type="email" required autocomplete="username" autofocus />
                      <Field form={loginForm} name="password" label="Password" type="password" required autocomplete="current-password" />
                      <Submit form={loginForm}>Sign in and join</Submit>
                    </form>
                  </Show>

                  <Show when={props.oidcEnabled}>
                    <div class="sso-block">
                      <a class="button-link" href={`/api/oidc/start?invite=${encodeURIComponent(props.token)}`}>
                        Sign in with SSO
                      </a>
                    </div>
                  </Show>
                </Match>
              </Switch>
            </>
          )}
        </Match>
      </Switch>
    </Frame>
  )
}
