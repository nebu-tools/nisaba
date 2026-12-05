/** The account screen: display name, password, theme and sign-out. */
import { For, Show, createSignal, type JSX } from "solid-js"
import { call } from "./api"
import { LIMITS, type User } from "./api.gen"
import { Frame } from "./Frame"
import { refreshSession, serverUnreachable, signOut } from "./session"
import { setTheme, theme, type Theme } from "./theme"
import { Field, Submit, createForm } from "./ui"

const THEMES: { value: Theme; label: string }[] = [
  { value: "system", label: "Follow the system" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
]

export function Account(props: { user: User }): JSX.Element {
  const [saved, setSaved] = createSignal<"name" | "password">()
  const name = createForm({
    fields: ["name"],
    submit: async (v) => {
      setSaved(undefined)
      await call("account_update", { body: { name: v.name ?? "" } })
      await refreshSession()
      setSaved("name")
    },
  })
  let passwordForm!: HTMLFormElement
  const password = createForm({
    fields: ["current_password", "new_password"],
    // A wrong current password comes without a field name.
    fieldOf: { wrong_credentials: "current_password" },
    submit: async (v) => {
      setSaved(undefined)
      await call("password_change", { body: { current_password: v.current_password ?? "", new_password: v.new_password ?? "" } })
      passwordForm.reset()
      setSaved("password")
    },
  })
  const [signOutError, setSignOutError] = createSignal<string>()
  const leave = (everywhere: boolean): void => {
    setSignOutError(undefined)
    signOut(everywhere).catch((error: unknown) => setSignOutError(error instanceof Error ? error.message : String(error)))
  }
  return (
    <Frame narrow>
      <h1>Account</h1>
      <p class="lead">{props.user.email}</p>

      <section aria-labelledby="account-name">
        <h2 id="account-name">Name</h2>
        <form onSubmit={name.submit} novalidate>
          <Field form={name} name="name" label="Display name" hint="Other members see this name." value={props.user.name} required maxLength={LIMITS.nameMaxChars} autocomplete="name" />
          <Submit form={name}>Save name</Submit>
          <Show when={saved() === "name"}>
            <span class="done" role="status">
              Name saved.
            </span>
          </Show>
        </form>
      </section>

      <section aria-labelledby="account-password">
        <h2 id="account-password">Password</h2>
        <Show
          when={props.user.has_password}
          fallback={
            <p class="hint">
              This account signs in with single sign-on and has no local password. An administrator can create a password-reset link if you need a local password.
            </p>
          }
        >
          <form ref={(el) => (passwordForm = el)} onSubmit={password.submit} novalidate>
            <Field form={password} name="current_password" label="Current password" type="password" required autocomplete="current-password" />
            <Field
              form={password}
              name="new_password"
              label="New password"
              type="password"
              hint={`At least ${LIMITS.passwordMinChars} characters. Changing it signs out your other devices.`}
              required
              autocomplete="new-password"
            />
            <Submit form={password}>Change password</Submit>
            <Show when={saved() === "password"}>
              <span class="done" role="status">
                Password changed. Your other devices are signed out.
              </span>
            </Show>
          </form>
        </Show>
      </section>

      <section aria-labelledby="account-theme">
        <h2 id="account-theme">Theme</h2>
        <div class="choices" role="radiogroup" aria-labelledby="account-theme">
          <For each={THEMES}>
            {(t) => (
              <label>
                <input type="radio" name="theme" value={t.value} checked={theme() === t.value} onChange={() => setTheme(t.value)} /> {t.label}
              </label>
            )}
          </For>
        </div>
      </section>

      <section aria-labelledby="account-sessions">
        <h2 id="account-sessions">Sign out</h2>
        <p class="hint">Changes you have not sent stay on this device and are sent when you sign in again.</p>
        <div class="button-row">
          <button type="button" disabled={serverUnreachable()} onClick={() => leave(false)}>
            Sign out
          </button>
          <button type="button" class="quiet" disabled={serverUnreachable()} onClick={() => leave(true)}>
            Sign out on every device
          </button>
        </div>
        <Show when={signOutError()}>
          <p class="form-error" role="alert">
            {signOutError()}
          </p>
        </Show>
      </section>
    </Frame>
  )
}
