/**
 * Completing an administrator-issued password reset (`/reset/{token}`).
 */
import { Match, Switch, createResource, createSignal, type JSX } from "solid-js"
import { ApiFailure, call } from "./api"
import { LIMITS } from "./api.gen"
import { Frame } from "./Frame"
import { follow, navigate } from "./router"
import { refreshSession } from "./session"
import { Field, Submit, createForm } from "./ui"

export function ResetPassword(props: { token: string }): JSX.Element {
  const [info] = createResource(
    () => props.token,
    (token) => call("password_reset_get", { params: { token } }),
  )
  const [mismatch, setMismatch] = createSignal<string>()

  const form = createForm({
    fields: ["password", "confirm"],
    submit: async (v) => {
      setMismatch(undefined)
      const pw = v.password ?? ""
      const confirm = v.confirm ?? ""
      if (pw !== confirm) {
        setMismatch("Passwords do not match.")
        return
      }
      await call("password_reset_complete", {
        params: { token: props.token },
        body: { password: pw },
      })
      await refreshSession()
      navigate("/", "replace")
    },
  })

  return (
    <Frame narrow>
      <Switch>
        <Match when={info.loading}>
          <p class="empty" aria-busy="true">
            Checking reset link…
          </p>
        </Match>
        <Match when={info.error}>
          <h1>Reset link unavailable</h1>
          <p class="form-error" role="alert">
            {info.error instanceof ApiFailure ? info.error.message : "This password-reset link is not valid."}
          </p>
          <p class="after-form">
            <a href="/" onClick={follow}>
              Go to Nisaba
            </a>
          </p>
        </Match>
        <Match when={info()}>
          {(reset) => (
            <>
              <h1>Set a new password</h1>
              <p class="lead">
                Account: <strong>{reset().user_name}</strong>
              </p>
              <form onSubmit={form.submit} novalidate>
                <Field
                  form={form}
                  name="password"
                  label="New password"
                  type="password"
                  hint={`At least ${LIMITS.passwordMinChars} characters. This signs out all existing sessions.`}
                  required
                  autocomplete="new-password"
                  autofocus
                />
                <Field
                  form={form}
                  name="confirm"
                  label="Confirm password"
                  type="password"
                  required
                  autocomplete="new-password"
                />
                {mismatch() && (
                  <p class="form-error" role="alert">
                    {mismatch()}
                  </p>
                )}
                <Submit form={form}>Set password and sign in</Submit>
              </form>
            </>
          )}
        </Match>
      </Switch>
    </Frame>
  )
}
