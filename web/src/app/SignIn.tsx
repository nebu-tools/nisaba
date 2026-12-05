/** The two screens before a session exists: first-run setup and sign-in. */
import { Show, type JSX } from "solid-js"
import { call } from "./api"
import { LIMITS } from "./api.gen"
import { Frame } from "./Frame"
import { consumeOidcError } from "./oidc"
import { refreshSession } from "./session"
import { Field, Submit, createForm } from "./ui"

export function Setup(props: { codeNeeded: boolean }): JSX.Element {
  const form = createForm({
    fields: ["setup_code", "name", "email", "password"],
    // The server names the field for most refusals; these codes name none.
    fieldOf: { wrong_setup_code: "setup_code", email_taken: "email" },
    submit: async (v) => {
      try {
        await call("setup", {
          body: { name: v.name ?? "", email: v.email ?? "", password: v.password ?? "", ...(props.codeNeeded ? { setup_code: v.setup_code ?? "" } : {}) },
        })
      } finally {
        // After `setup_done` someone else owns the server: show the sign-in screen.
        await refreshSession()
      }
    },
  })
  return (
    <Frame narrow>
      <h1>Set up Nisaba</h1>
      <p class="lead">This server has no accounts yet. The account you create here is its administrator.</p>
      <form onSubmit={form.submit} novalidate>
        <Show when={props.codeNeeded}>
          <Field
            form={form}
            name="setup_code"
            label="Setup code"
            hint="The server printed this code when it started. Look at its output."
            required
            autocomplete="off"
            spellcheck={false}
            autofocus
          />
        </Show>
        <Field form={form} name="name" label="Name" autocomplete="name" maxLength={LIMITS.nameMaxChars} autofocus={!props.codeNeeded} />
        <Field form={form} name="email" label="Email" type="email" required autocomplete="username" />
        <Field
          form={form}
          name="password"
          label="Password"
          type="password"
          hint={`At least ${LIMITS.passwordMinChars} characters.`}
          required
          autocomplete="new-password"
        />
        <Submit form={form}>Create the administrator account</Submit>
      </form>
    </Frame>
  )
}

export function SignIn(props: { oidcEnabled?: boolean }): JSX.Element {
  const oidcError = consumeOidcError()
  const form = createForm({
    fields: ["email", "password"],
    fieldOf: { wrong_credentials: "password" },
    submit: async (v) => {
      await call("login", { body: { email: v.email ?? "", password: v.password ?? "" } })
      await refreshSession()
    },
  })
  return (
    <Frame narrow>
      <h1>Sign in</h1>
      <Show when={oidcError}>
        {(msg) => (
          <p class="form-error" role="alert">
            {msg()}
          </p>
        )}
      </Show>
      <form onSubmit={form.submit} novalidate>
        <Field form={form} name="email" label="Email" type="email" required autocomplete="username" autofocus />
        <Field form={form} name="password" label="Password" type="password" required autocomplete="current-password" />
        <Submit form={form}>Sign in</Submit>
      </form>
      <Show when={props.oidcEnabled}>
        <div class="sso-block">
          <a class="button-link" href="/api/oidc/start">
            Sign in with SSO
          </a>
        </div>
      </Show>
      <p class="hint after-form">The administrator of this server makes accounts, or a project owner can send you an invitation link.</p>
    </Frame>
  )
}
