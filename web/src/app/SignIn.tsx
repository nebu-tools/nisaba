/** The two screens before a session exists: first-run setup and sign-in. */
import { Show, type JSX } from "solid-js"
import { call } from "./api"
import { LIMITS } from "./api.gen"
import { Frame } from "./Frame"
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

const OIDC_ERRORS: Record<string, string> = {
  invitation_required: "An invitation link is required to create an account on this server.",
  email_taken: "An account with that email already exists. Sign in with your password instead.",
  invitation_invalid: "That invitation link is no longer valid.",
  invalid_state: "Your sign-in session expired or did not match. Please try again.",
  not_configured: "Single sign-on is not configured on this server.",
  provider_error: "Could not reach the single sign-on provider. Please try again.",
  auth_failed: "Single sign-on did not complete. Please try again.",
}

function oidcErrorMessage(): string | undefined {
  const code = new URLSearchParams(location.search).get("oidc_error")
  if (!code) return undefined
  return OIDC_ERRORS[code] ?? "Single sign-on failed. Please try again."
}

export function SignIn(props: { oidcEnabled?: boolean }): JSX.Element {
  const oidcError = oidcErrorMessage()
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
